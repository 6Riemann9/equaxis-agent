/**
 * Agent 实时事件流与游标增量拉取协议类型。
 */

import type { ApprovalDecision, ApprovalItem, ApprovalOutcome } from "./approvals-background.js";
import type { AskUserToolData, ChatMessageUsage, ChatVerification, ToolExecutionCard } from "./chat.js";
import type { SwarmBoardMessage, SwarmOverviewSnapshot } from "./swarm.js";
import type { SessionTaskGraph } from "./todos.js";

export type AgentStreamEvent =
  | { sessionId: string; type: "status"; isRunning: boolean; cursor?: number }
  | { sessionId: string; type: "message_start"; messageId: string; modelLabel?: string; cursor?: number }
  | { sessionId: string; type: "text_delta"; messageId: string; delta: string; cursor?: number }
  | { sessionId: string; type: "thinking_delta"; messageId: string; delta: string; cursor?: number }
  | { sessionId: string; type: "tool_start"; messageId: string; tool: ToolExecutionCard; cursor?: number }
  | { sessionId: string; type: "tool_update"; messageId: string; toolId: string; output: string; cursor?: number }
  | {
      sessionId: string;
      type: "tool_end";
      execution?: ToolExecutionCard["execution"];
      messageId: string;
      toolId: string;
      status: "done" | "error" | "aborted";
      output?: string;
      durationMs?: number;
      diffAdded?: number;
      diffRemoved?: number;
      askUser?: AskUserToolData;
      cursor?: number;
    }
  | {
      sessionId: string;
      type: "message_end";
      messageId: string;
      modelLabel?: string;
      planPending?: boolean;
      expectingTools?: boolean;
      aborted?: boolean;
      usage?: ChatMessageUsage;
      cursor?: number;
    }
  | { sessionId: string; type: "thinking_level_changed"; level: string; cursor?: number }
  | { sessionId: string; type: "error"; message: string; cursor?: number }
  | { sessionId: string; type: "agent_end"; cursor?: number }
  | {
      sessionId: string;
      type: "verification";
      entryId: string;
      proposalEntryId?: string;
      at: number;
      verification: ChatVerification;
      text: string;
      cursor?: number;
    }
  | { sessionId: string; type: "system_notice"; level: "info" | "warn" | "error"; message: string; cursor?: number }
  | { sessionId: string; type: "approval_requested"; approval: ApprovalItem; cursor?: number }
  | {
      sessionId: string;
      type: "approval_resolved";
      id: string;
      decision: ApprovalDecision;
      outcome?: ApprovalOutcome;
      reason?: string;
      cursor?: number;
    }
  | { sessionId: string; type: "notification_dispatch"; title: string; body: string; cursor?: number }
  | { sessionId: string; type: "todo_updated"; graph: SessionTaskGraph; cursor?: number }
  | { sessionId: string; type: "swarm_updated"; overview: SwarmOverviewSnapshot; cursor?: number }
  | {
      sessionId: string;
      type: "swarm_board_message";
      swarmId: string;
      message: SwarmBoardMessage;
      cursor?: number;
    };

export type CursoredAgentStreamEvent = AgentStreamEvent & {
  cursor: number;
  timestamp?: string;
};

export interface AgentEventsDeltaPayload {
  events: CursoredAgentStreamEvent[];
  latestCursor: number;
  oldestCursor: number;
  gap: boolean;
  hasMore: boolean;
}
