import type { ChatMessage, ToolExecutionCard } from "@shared/protocol";
import type { MascotAction, MascotRemark } from "@shared/mascot";

export interface MascotSession {
  messages: readonly ChatMessage[];
  running: boolean;
  stopping: boolean;
  awaitingApproval: boolean;
}

function toolRemark(tool: ToolExecutionCard): MascotRemark {
  const name = tool.name.toLowerCase();
  if (/^(edit|write|apply_patch|multi[_-]?edit|write_file|edit_file)$/.test(name)) return "edit";
  if (/^(read|read_file|grep|find|ls|search|glob)$/.test(name)) return "read";
  if (!/^(bash|shell|powershell|cmd|exec_command|terminal)$/.test(name)) return "working";
  // Classify locally. File names, command lines and output stay in the workbench.
  const cmd = (tool.argsSummary ?? "").trim().toLowerCase();
  if (/^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)? (?:run )?|cargo |go |dotnet )test\b|^(?:node --test|(?:npx )?(?:vitest|jest|playwright test)|(?:python[3]? -m )?pytest)\b/.test(cmd)) return "test";
  if (/^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)? (?:run )?|cargo |go |dotnet )(?:build|lint|check|typecheck)\b|^(?:npx )?tsc\b/.test(cmd)) return "build";
  return "command";
}

function* currentTools(messages: MascotSession["messages"]) {
  for (let i = messages.length - 1; i >= 0 && messages[i].role !== "user"; i--) {
    const tools = messages[i].tools ?? [];
    for (let j = tools.length - 1; j >= 0; j--) yield tools[j];
  }
}

export function activityRemark({ messages, running, stopping, awaitingApproval }: MascotSession): MascotRemark | null {
  if (stopping) return null;
  if (awaitingApproval) return "approval";
  const last = messages.at(-1);
  if (last?.planPending && !last.aborted) return "plan";
  if (!running) return null;
  let active: ToolExecutionCard | undefined;
  for (const tool of currentTools(messages)) {
    if (tool.status !== "running") continue;
    if (tool.approval?.status === "pending") return "approval";
    if (tool.askUser?.answer === null && !tool.askUser.cancelled) return "question";
    active ??= tool;
  }
  if (active) return toolRemark(active);
  return last?.role === "assistant" && last.streaming && last.text.trim() ? "reply" : "working";
}

export function finishRemark(session: MascotSession): MascotRemark | null {
  const { messages, running, stopping, awaitingApproval } = session;
  const last = messages.at(-1);
  if (running || stopping || awaitingApproval || last?.aborted || last?.planPending || last?.streaming) return null;
  let edited = false;
  let issue = last?.verification?.status === "failed" || last?.verification?.status === "revise";
  for (const tool of currentTools(messages)) {
    if (tool.status === "aborted" || tool.askUser?.cancelled || tool.approval?.decision === "deny" ||
        (tool.approval?.status && tool.approval.status !== "approved")) return null;
    if (tool.status === "error" || (tool.execution?.exitCode ?? 0) !== 0) issue = true;
    if (tool.status === "done" && toolRemark(tool) === "edit") edited = true;
  }
  if (issue) return "issue";
  return completedReply(session) ? (edited ? "review" : "done") : null;
}

/** Use only the pane's own current turn. Never infer an outcome from the words in a reply. */
export function sessionGesture({ messages, running, stopping, awaitingApproval }: MascotSession): MascotAction {
  if (stopping) return "rest";
  if (awaitingApproval) return "offer";
  const last = messages.at(-1);
  const reply = last?.role === "assistant" ? last : undefined;
  if (reply?.planPending && !reply.aborted) return "offer";
  if (!running) return messages.length === 0 ? "wave" : "rest";

  for (let i = messages.length - 1; i >= 0 && messages[i].role !== "user"; i--) {
    const tools = messages[i].tools;
    if (tools?.some((tool) => tool.status === "running" && tool.approval?.status === "pending")) return "offer";
    if (tools?.some((tool) => tool.status === "running")) return "type";
  }
  return reply?.streaming && reply.text.trim() ? "type" : "read";
}

export function completedReply({ messages, running, stopping, awaitingApproval }: MascotSession): boolean {
  const last = messages.at(-1);
  if (running || stopping || awaitingApproval || last?.role !== "assistant" ||
      last.aborted || last.streaming || last.planPending || !last.text.trim()) return false;
  for (let i = messages.length - 1; i >= 0 && messages[i].role !== "user"; i--) {
    if (messages[i].aborted || messages[i].tools?.some((tool) =>
      tool.status !== "done" || (tool.approval?.status && tool.approval.status !== "approved") ||
      tool.approval?.decision === "deny" || tool.askUser?.cancelled ||
      (tool.execution?.exitCode != null && tool.execution.exitCode !== 0)
    )) return false;
  }
  return true;
}
