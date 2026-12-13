import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { WORKSPACE_EVENT_STATUS_KEY, encodeWorkspaceEvent } from "#protocol/workspace-events";
import { consumeScheduleChange } from "../../src/harness/schedule-consent.mjs";

export default function automationTools(pi: ExtensionAPI) {
  const optional = Type.Optional(Type.String({ minLength: 1, maxLength: 256 }));
  pi.registerTool({
    name: "schedule_manage", label: "Schedule", defaultActive: false,
    description: "List, create, pause, resume or delete project schedules. Changes need fresh human consent. Creation requires both positive USD caps and a cron or every Nm interval.",
    parameters: Type.Object({
      action: Type.Union(["list","create","pause","resume","delete"].map(a => Type.Literal(a))),
      id: optional, name: optional, schedule: optional, goalId: optional,
      prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 16000 })),
      maxBudgetUsd: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
      maxTotalBudgetUsd: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
      isolatedWorktree: Type.Optional(Type.Boolean()), enforceIsolatedWorktree: Type.Optional(Type.Boolean())
    }, { additionalProperties: false }),
    async execute(id,input,signal,_update,ctx) {
      const { manageSchedule } = await import("../../src/scheduled-tasks-store.mjs");
      signal?.throwIfAborted();
      const approved = input.action !== "list" && consumeScheduleChange(ctx,id,input);
      const details = await manageSchedule({projectRoot:ctx.cwd,approved},input);
      return { content: [{type:"text" as const,text:JSON.stringify(details)}],details };
    }
  });
  pi.registerTool({
    name:"notify_user", label:"Notify user", defaultActive:false,
    description:"Send a short notice via configured user channels only. Do not include credentials.",
    parameters: Type.Object({
      title:Type.String({minLength:1,maxLength:150}),body:Type.String({minLength:1,maxLength:1800}),
      urgency:Type.Optional(Type.Union([Type.Literal("normal"),Type.Literal("critical")])),
      category:optional,dedupKey:optional
    },{additionalProperties:false}),
    async execute(_id,input,_signal,_update,ctx) {
      const { notifyUser } = await import("../../src/user-notifier.mjs");
      const dispatch = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE && ctx.hasUI
        ? (notice: {title:string;body:string}) => ctx.ui.setStatus(WORKSPACE_EVENT_STATUS_KEY,
          encodeWorkspaceEvent({kind:"notification.dispatch",...notice})) : undefined;
      const details = await notifyUser({projectRoot:ctx.cwd,dispatch,ui:ctx.ui},input);
      return {content:[{type:"text" as const,text:JSON.stringify(details)}],details};
    }
  });
}
