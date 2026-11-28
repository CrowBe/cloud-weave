import { z } from "zod";

export const ToolNameSchema = z.string().regex(/^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_.-]+$/);
export const ToolSourceSchema = z.enum(["cloud_saas", "edge", "device"]);
export const ToolRiskLevelSchema = z.enum(["low", "medium", "high", "critical"]);
export const JsonSchemaMetadataSchema = z.union([z.boolean(), z.record(z.string(), z.unknown())]);

export const ToolDescriptorSchema = z.object({
  name: ToolNameSchema,
  description: z.string(),
  source: ToolSourceSchema,
  inputSchema: JsonSchemaMetadataSchema,
  outputSchema: JsonSchemaMetadataSchema.optional(),
  riskLevel: ToolRiskLevelSchema,
  nodeId: z.string().min(1).optional(),
});

export const ToolSearchResultSchema = z.object({
  tool: ToolDescriptorSchema,
  score: z.number(),
});

export const ToolInvokeRequestSchema = z.object({
  invocationId: z.string().min(1),
  toolName: ToolNameSchema,
  arguments: z.record(z.string(), z.json()),
});

export const ToolInvokeResultSchema = z.discriminatedUnion("status", [
  z.object({ invocationId: z.string().min(1), status: z.literal("ok"), output: z.json() }),
  z.object({ invocationId: z.string().min(1), status: z.literal("error"), error: z.string().min(1) }),
]);

export const LintRepairRecordSchema = z.object({
  id: z.string().min(1),
  toolName: ToolNameSchema,
  path: z.string(),
  reason: z.string(),
  before: z.json(),
  after: z.json(),
});

export type ToolDescriptor = z.infer<typeof ToolDescriptorSchema>;
export type ToolSource = z.infer<typeof ToolSourceSchema>;
export type ToolRiskLevel = z.infer<typeof ToolRiskLevelSchema>;
export type ToolSearchResult = z.infer<typeof ToolSearchResultSchema>;
export type ToolInvokeRequest = z.infer<typeof ToolInvokeRequestSchema>;
export type ToolInvokeResult = z.infer<typeof ToolInvokeResultSchema>;
export type LintRepairRecord = z.infer<typeof LintRepairRecordSchema>;
