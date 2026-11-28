import { z } from "zod";
import {
  CapabilityLeaseRequestSchema, DeviceNodeRecordSchema, NodeIdSchema,
  PublicCapabilityLeaseSchema, PublicKeyBase64UrlSchema,
} from "./device.js";
import { IamAuditLogSchema, RoleSchema, WorkspaceMemberSchema } from "./iam.js";
import { OAuthProviderSchema, ProviderConnectionSchema, ProviderIdSchema, RoutingPolicySchema } from "./providers.js";
import { NodeScoreBreakdownSchema, RoutingDecisionSchema, SessionMessageSchema, SessionStreamEventSchema } from "./session.js";
import {
  LintRepairRecordSchema, ToolDescriptorSchema, ToolInvokeRequestSchema,
  ToolInvokeResultSchema, ToolRiskLevelSchema, ToolSearchResultSchema,
} from "./tools.js";
import { TraceSpanSchema } from "./traces.js";

const id = z.string().min(1);

export const TurnInputSchema = z.object({
  prompt: z.string().trim().min(1).max(65_536),
  provider: ProviderIdSchema.optional(),
  model: z.string().min(1).max(150).optional(),
  preferredOs: z.string().max(80).optional(),
});

export const ToolChannelEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("chunk"), delta: z.string() }),
  z.object({ type: z.literal("result"), result: ToolInvokeResultSchema }),
]);

export const GuardrailApprovalSchema = z.object({
  approvalId: z.string(),
  invocation: ToolInvokeRequestSchema,
  riskLevel: ToolRiskLevelSchema,
  status: z.enum(["pending", "approved", "denied"]),
});

export const ConsoleRunSchema = z.object({
  id: z.string(),
  status: z.enum(["streaming", "done", "cancelled", "error"]),
  thought: z.string(),
  text: z.string(),
  routing: RoutingDecisionSchema.nullable(),
  nodeScores: z.array(NodeScoreBreakdownSchema),
  pinnedTools: z.array(ToolDescriptorSchema),
  toolHits: z.array(ToolSearchResultSchema),
  invocations: z.array(ToolInvokeRequestSchema),
  results: z.array(ToolInvokeResultSchema),
  repairs: z.array(LintRepairRecordSchema),
  approvals: z.array(GuardrailApprovalSchema),
  terminal: z.string(),
  browser: z.string(),
  error: z.string().nullable(),
});

export const ConsoleSessionSchema = z.object({
  id: z.string(),
  messages: z.array(SessionMessageSchema),
  run: ConsoleRunSchema.nullable(),
});

export const SessionSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  createdAtMs: z.number().optional(),
});

export const TurnResultSchema = z.object({
  runId: z.string().optional(),
  status: z.enum(["idle", "running", "paused", "done", "error"]),
  events: z.array(SessionStreamEventSchema),
});

export const FleetLeaseRequestSchema = z.object({
  request: CapabilityLeaseRequestSchema,
  status: z.enum(["pending", "approved", "denied"]),
});

export const ProviderTestResultSchema = ProviderConnectionSchema.extend({
  lastValidatedAt: z.iso.datetime(),
});

export const DeviceRegistrationInputSchema = z.object({
  id: NodeIdSchema,
  name: z.string().trim().min(1).max(150),
  publicKey: PublicKeyBase64UrlSchema,
  mock: z.boolean().optional(),
});

export const DeviceRegistrationResponseSchema = z.object({
  node: DeviceNodeRecordSchema.nullable().optional(),
  workspacePublicKey: PublicKeyBase64UrlSchema,
  issuer: id,
  audience: id,
});

export const OAuthStartSchema = z.object({
  provider: OAuthProviderSchema,
  state: id,
  authorizationUrl: z.url(),
  mode: z.enum(["loopback", "redirect"]).default("redirect"),
});

export const LoopbackGrantSchema = z.object({
  code: id,
  state: id,
  redirectUri: z.url(),
});

export const BootstrapCapabilitiesSchema = z.object({
  local: z.boolean(),
  testSeed: z.boolean(),
});

const ProviderEntryWireSchema = z.object({
  connection: ProviderConnectionSchema,
});

export const BootstrapPayloadSchema = z.object({
  serverTimeMs: z.number().int().nonnegative(),
  capabilities: BootstrapCapabilitiesSchema.default({ local: false, testSeed: false }),
  iam: z.object({
    activeUserId: z.string().nullable(),
    activeRole: RoleSchema.nullable(),
    members: z.array(WorkspaceMemberSchema),
    auditLog: z.array(IamAuditLogSchema),
  }),
  fleet: z.object({
    nodes: z.array(DeviceNodeRecordSchema),
    requests: z.array(FleetLeaseRequestSchema),
    leases: z.array(PublicCapabilityLeaseSchema),
  }),
  providers: z.object({
    entries: z.record(ProviderIdSchema, ProviderEntryWireSchema),
    routingPolicy: RoutingPolicySchema,
  }),
  console: z.object({
    activeSessionId: z.string().nullable(),
    sessions: z.array(ConsoleSessionSchema),
  }),
  traces: z.object({
    spans: z.array(TraceSpanSchema),
  }),
});

export const SessionAgentFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("session_snapshot"), session: ConsoleSessionSchema }),
  z.object({ type: z.literal("session_event"), runId: id, event: SessionStreamEventSchema }),
]);

export const SessionClientCommandSchema = z.literal("sync");

export type TurnInput = z.infer<typeof TurnInputSchema>;
export type ToolChannelEvent = z.infer<typeof ToolChannelEventSchema>;
export type GuardrailApproval = z.infer<typeof GuardrailApprovalSchema>;
export type SessionSummary = z.infer<typeof SessionSummarySchema>;
export type TurnResult = z.infer<typeof TurnResultSchema>;
export type ProviderTestResult = z.infer<typeof ProviderTestResultSchema>;
export type DeviceRegistrationInput = z.infer<typeof DeviceRegistrationInputSchema>;
export type DeviceRegistrationResponse = z.infer<typeof DeviceRegistrationResponseSchema>;
export type OAuthStart = z.infer<typeof OAuthStartSchema>;
export type LoopbackGrant = z.infer<typeof LoopbackGrantSchema>;
export type BootstrapCapabilities = z.infer<typeof BootstrapCapabilitiesSchema>;
export type BootstrapPayload = z.infer<typeof BootstrapPayloadSchema>;
export type SessionAgentFrame = z.infer<typeof SessionAgentFrameSchema>;
export type SessionClientCommand = z.infer<typeof SessionClientCommandSchema>;
