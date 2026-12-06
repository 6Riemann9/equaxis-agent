import { zhChat } from "./chat";
import { zhCommon } from "./common";
import { zhHooks } from "./hooks";
import { zhPreview } from "./preview";
import { zhProjects } from "./projects";
import { zhSettings } from "./settings";
import { zhWorkspace } from "./workspace";

export const zhMessages = {
  ...zhCommon,
  ...zhWorkspace,
  ...zhChat,
  ...zhPreview,
  ...zhHooks,
  ...zhSettings,
  ...zhProjects
} as const;

export {
  zhChat,
  zhCommon,
  zhHooks,
  zhPreview,
  zhProjects,
  zhSettings,
  zhWorkspace
};
