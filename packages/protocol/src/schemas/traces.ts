import { z } from "zod";
import { ProviderIdSchema } from "./providers.js";
import { LintRepairRecordSchema } from "./tools.js";

const timestamp = z.number().nonnegative();
const tokens = z.number().int().nonnegative();
const id = z.string().min(1);
const status = z.enum(["unset", "ok", "error"]);

export const TraceSpanSchema = z.object({
  traceId: id,
  spanId: id,
  parentSpanId: id.nullish(),
  name: id,
  kind: z.enum(["internal", "server", "client", "producer", "consumer"]),
  service: id,
  status,
  startTimeMs: timestamp,
  endTimeMs: timestamp,
  durationMs: timestamp,
  tokensIn: tokens.optional(),
  tokensOut: tokens.optional(),
  nodeId: id.optional(),
  provider: ProviderIdSchema.optional(),
  model: id.optional(),
  attributes: z.record(z.string(), z.unknown()),
  lintRepairs: z.array(LintRepairRecordSchema),
}).refine((span) => span.startTimeMs <= span.endTimeMs, {
  path: ["endTimeMs"], message: "Span end precedes span start",
});

export const TraceFilterSchema = z.object({
  traceId: id.optional(),
  service: id.optional(),
  status: status.optional(),
  nodeId: id.optional(),
  provider: ProviderIdSchema.optional(),
  model: id.optional(),
  fromMs: timestamp.optional(),
  toMs: timestamp.optional(),
  query: z.string().optional(),
  repairedOnly: z.boolean().optional(),
});

export const LintRepairEntrySchema = z.object({
  traceId: id.optional(),
  spanId: id.optional(),
  repair: LintRepairRecordSchema,
});

export type TraceSpan = z.infer<typeof TraceSpanSchema>;
export type TraceFilter = z.infer<typeof TraceFilterSchema>;
export type LintRepairEntry = z.infer<typeof LintRepairEntrySchema>;
