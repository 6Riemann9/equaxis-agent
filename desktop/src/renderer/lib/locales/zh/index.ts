import { zhA11y } from "./a11y";
import { zhChat } from "./chat";
import { zhCommon } from "./common";
import { zhDiagnostics } from "./diagnostics";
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
  ...zhPreview,
  ...zhHooks,
  ...zhSettings,
  ...zhProjects
} as const;

export {
  zhA11y,
  zhChat,
  zhCommon,
  zhDiagnostics,
  zhHooks,
  zhPreview,
  zhProjects,
  zhSettings,
  zhWorkspace
};
