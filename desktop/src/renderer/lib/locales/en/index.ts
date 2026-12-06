import { enA11y } from "./a11y";
import { enChat } from "./chat";
import { enCommon } from "./common";
import { enEvalBench } from "./eval-bench";
import { enHooks } from "./hooks";
import { enPreview } from "./preview";
import { enProjects } from "./projects";
import { enSettings } from "./settings";
import { enWorkspace } from "./workspace";
import type { zhMessages } from "../zh";

export const enMessages = {
  ...enCommon,
  ...enA11y,
  ...enWorkspace,
  ...enChat,
  ...enPreview,
  ...enHooks,
  ...enSettings,
  ...enProjects,
  ...enEvalBench
} as const satisfies Record<keyof typeof zhMessages, string>;

export {
  enA11y,
  enChat,
  enCommon,
  enEvalBench,
  enHooks,
  enPreview,
  enProjects,
  enSettings,
  enWorkspace
};
