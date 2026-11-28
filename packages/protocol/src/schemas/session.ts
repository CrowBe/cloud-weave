import { z } from "zod";
import { ProviderIdSchema } from "./providers.js";
import {
  LintRepairRecordSchema, ToolDescriptorSchema, ToolInvokeRequestSchema,
  ToolInvokeResultSchema, ToolRiskLevelSchema, ToolSearchResultSchema,
} from "./tools.js";

const id = z.string().min(1);
const timestampMs = z.number().int().nonnegative();

export const RoutingDecisionSchema = z.object({
  provider: ProviderIdSchema,
  model: id,
  nodeId: id.optional(),
  reason: z.string(),
});

export const NodeScoreBreakdownSchema = z.object({
  nodeId: id,
  totalScore: z.number(),
  factors: z.record(z.string(), z.number()),
});

export const SessionMessageSchema = z.object({
  id,
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string(),
  createdAtMs: timestampMs,
});

export const SessionStreamEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("thought_delta"), delta: z.string() }),
  z.object({ type: z.literal("text_delta"), delta: z.string() }),
  z.object({ type: z.literal("routing_badge"), decision: RoutingDecisionSchema }),
  z.object({ type: z.literal("node_schedule"), scores: z.array(NodeScoreBreakdownSchema) }),
  z.object({ type: z.literal("pinned_tools"), tools: z.array(ToolDescriptorSchema) }),
  z.object({ type: z.literal("tool_search"), results: z.array(ToolSearchResultSchema) }),
  z.object({ type: z.literal("tool_invoke"), request: ToolInvokeRequestSchema }),
  z.object({ type: z.literal("tool_result"), result: ToolInvokeResultSchema }),
  z.object({ type: z.literal("lint_repair"), repair: LintRepairRecordSchema }),
  z.object({
    type: z.literal("guardrail_approval_required"), approvalId: id,
    invocation: ToolInvokeRequestSchema, riskLevel: ToolRiskLevelSchema,
  }),
  z.object({ type: z.literal("guardrail_approval_resolved"), approvalId: id, approved: z.boolean() }),
  z.object({ type: z.literal("terminal_output_chunk"), chunk: z.string() }),
  z.object({ type: z.literal("browser_output_chunk"), chunk: z.string() }),
  z.object({ type: z.literal("done") }),
  z.object({ type: z.literal("error"), message: z.string().min(1) }),
]);

export type RoutingDecision = z.infer<typeof RoutingDecisionSchema>;
export type NodeScoreBreakdown = z.infer<typeof NodeScoreBreakdownSchema>;
export type SessionMessage = z.infer<typeof SessionMessageSchema>;
export type SessionStreamEvent = z.infer<typeof SessionStreamEventSchema>;
