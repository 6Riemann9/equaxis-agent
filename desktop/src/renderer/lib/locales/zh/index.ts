import { zhA11y } from "./a11y";
import { zhChat } from "./chat";
import { zhCommon } from "./common";
import { zhHooks } from "./hooks";
import { zhPreview } from "./preview";
import { zhProjects } from "./projects";
import { zhSettings } from "./settings";
import { zhWorkspace } from "./workspace";

export const zhMessages = {
  ...zhCommon,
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
  zhHooks,
  zhPreview,
  zhProjects,
  zhSettings,
  zhWorkspace
};
