import type { NodeScoreBreakdown, RoutingDecision, SessionMessage, SessionStreamEvent } from "../schemas/session.js";
import type { LintRepairRecord, ToolDescriptor, ToolInvokeRequest, ToolInvokeResult, ToolSearchResult } from "../schemas/tools.js";
import type { GuardrailApproval } from "../schemas/wire.js";

export interface ConsoleRun {
  id: string;
  status: "streaming" | "done" | "cancelled" | "error";
  thought: string;
  text: string;
  routing: RoutingDecision | null;
  nodeScores: readonly NodeScoreBreakdown[];
  pinnedTools: readonly ToolDescriptor[];
  toolHits: readonly ToolSearchResult[];
  invocations: readonly ToolInvokeRequest[];
  results: readonly ToolInvokeResult[];
  repairs: readonly LintRepairRecord[];
  approvals: readonly GuardrailApproval[];
  terminal: string;
  browser: string;
  error: string | null;
}

export interface ConsoleSession {
  id: string;
  messages: readonly SessionMessage[];
  run: ConsoleRun | null;
}

export interface ConsoleState {
  activeSessionId: string | null;
  sessions: readonly ConsoleSession[];
}

export type ConsoleAction =
  | { type: "console/switchSession"; sessionId: string }
  | { type: "console/upsertSession"; session: ConsoleSession }
  | { type: "console/submitPrompt"; sessionId: string; runId: string; message: SessionMessage }
  | { type: "console/streamEvent"; sessionId: string; runId: string; event: SessionStreamEvent }
  | { type: "console/cancel"; sessionId: string; runId: string };

export const initialConsoleState: ConsoleState = { activeSessionId: null, sessions: [] };

export function createConsoleRun(runId: string): ConsoleRun {
  return {
    id: runId,
    status: "streaming",
    thought: "",
    text: "",
    routing: null,
    nodeScores: [],
    pinnedTools: [],
    toolHits: [],
    invocations: [],
    results: [],
    repairs: [],
    approvals: [],
    terminal: "",
    browser: "",
    error: null,
  };
}

export function applyConsoleStreamEvent(run: ConsoleRun, event: SessionStreamEvent): ConsoleRun {
  switch (event.type) {
    case "thought_delta":
      return { ...run, thought: run.thought + event.delta };
    case "text_delta":
      return { ...run, text: run.text + event.delta };
    case "routing_badge":
      return { ...run, routing: event.decision };
    case "node_schedule":
      return { ...run, nodeScores: event.scores };
    case "pinned_tools":
      return { ...run, pinnedTools: event.tools };
    case "tool_search":
      return { ...run, toolHits: event.results };
    case "tool_invoke":
      return { ...run, invocations: [...run.invocations, event.request] };
    case "tool_result":
      return { ...run, results: [...run.results, event.result] };
    case "lint_repair":
      return { ...run, repairs: [...run.repairs, event.repair] };
    case "guardrail_approval_required": {
      const { approvalId, invocation, riskLevel } = event;
      if (run.approvals.some((approval) => approval.approvalId === approvalId)) return run;
      return { ...run, approvals: [...run.approvals, { approvalId, invocation, riskLevel, status: "pending" }] };
    }
    case "guardrail_approval_resolved":
      return {
        ...run,
        approvals: run.approvals.map((approval) => approval.approvalId === event.approvalId && approval.status === "pending"
          ? { ...approval, status: event.approved ? "approved" : "denied" } : approval),
      };
    case "terminal_output_chunk":
      return { ...run, terminal: run.terminal + event.chunk };
    case "browser_output_chunk":
      return { ...run, browser: run.browser + event.chunk };
    case "done":
      return { ...run, status: "done" };
    case "error":
      return { ...run, status: "error", error: event.message };
  }
}

export function consoleReducer(state: ConsoleState, action: ConsoleAction): ConsoleState {
  switch (action.type) {
    case "console/switchSession":
      return {
        activeSessionId: action.sessionId,
        sessions: state.sessions.some(({ id }) => id === action.sessionId)
          ? state.sessions : [...state.sessions, { id: action.sessionId, messages: [], run: null }],
      };
    case "console/upsertSession": {
      const exists = state.sessions.some(({ id }) => id === action.session.id);
      const sessions = exists
        ? state.sessions.map((entry) => entry.id === action.session.id ? action.session : entry)
        : [...state.sessions, action.session];
      return { ...state, sessions };
    }
    case "console/submitPrompt": {
      const session = state.sessions.find(({ id }) => id === action.sessionId);
      if (!session || session.run?.status === "streaming" || session.run?.id === action.runId) return state;
      if (action.message.role !== "user" || !action.message.content.trim()) return state;
      if (session.messages.some(({ id }) => id === action.message.id)) return state;
      const updated = { ...session, messages: [...session.messages, action.message], run: createConsoleRun(action.runId) };
      return { ...state, sessions: state.sessions.map((entry) => entry === session ? updated : entry) };
    }
    case "console/streamEvent":
    case "console/cancel": {
      const session = state.sessions.find(({ id }) => id === action.sessionId);
      const run = session?.run;
      if (!session || !run || run.id !== action.runId || run.status !== "streaming") return state;
      const nextRun: ConsoleRun = action.type === "console/cancel"
        ? { ...run, status: "cancelled" } : applyConsoleStreamEvent(run, action.event);
      if (nextRun === run) return state;
      const messages = nextRun.status === "done" && nextRun.text ? [...session.messages, {
        id: `${nextRun.id}:assistant`, role: "assistant" as const, content: nextRun.text,
        createdAtMs: session.messages.at(-1)?.createdAtMs ?? 0,
      }] : session.messages;
      return {
        ...state, sessions: state.sessions.map((entry) => entry === session ? { ...session, messages, run: nextRun } : entry),
      };
    }
  }
}

export function selectActiveSession(state: ConsoleState): ConsoleSession | null {
  return state.sessions.find((session) => session.id === state.activeSessionId) ?? null;
}

export function selectTranscriptMessages(session: ConsoleSession): readonly SessionMessage[] {
  if (!session.run) return session.messages;
  const promptIndex = session.messages.findLastIndex((message) => message.role === "user");
  return promptIndex >= 0 ? session.messages.slice(0, promptIndex + 1) : session.messages;
}

export function selectOutputLines(run: ConsoleRun, stream: "terminal" | "browser"): string[] {
  return run[stream] === "" ? [] : run[stream].split(/\r?\n/);
}
