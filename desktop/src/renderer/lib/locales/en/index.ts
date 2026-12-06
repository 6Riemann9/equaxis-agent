import { enA11y } from "./a11y";
import { enCcsChat } from "./ccs-chat";
import { enCcsComposer } from "./ccs-composer";
import { enChat } from "./chat";
import { enChatTools } from "./chat-tools";
import { enCommon } from "./common";
import { enDiagnostics } from "./diagnostics";
import { enEvalBench } from "./eval-bench";
import { enHooks } from "./hooks";
import { enPreview } from "./preview";
import { enProjects } from "./projects";
import { enSettings } from "./settings";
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
  ...enSettings,
  ...enProjects,
  ...enEvalBench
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
  enPreview,
  enProjects,
  enSettings,
  enWorkspace
};
