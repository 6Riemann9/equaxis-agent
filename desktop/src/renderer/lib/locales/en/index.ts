import { enA11y } from "./a11y";
import { enChat } from "./chat";
import { enChatTools } from "./chat-tools";
import { enCommon } from "./common";
import { enDiagnostics } from "./diagnostics";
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
  ...enChatTools,
  ...enPreview,
  ...enHooks,
  ...enSettings,
  ...enProjects
} as const satisfies Record<keyof typeof zhMessages, string>;

export {
  enA11y,
  enChat,
  enChatTools,
  enCommon,
  enDiagnostics,
  enHooks,
  enPreview,
  enProjects,
  enSettings,
  enWorkspace
};
