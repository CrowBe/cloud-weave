import { z } from "zod";
import type { ToolDescriptor } from "./schemas/tools.js";

export const InferenceDeltaSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("thought"), delta: z.string() }),
  z.object({ type: z.literal("text"), delta: z.string() }),
  z.object({ type: z.literal("tool_call"), id: z.string(), name: z.string(), arguments: z.unknown() }),
  z.object({ type: z.literal("usage"), tokensIn: z.number().int().nonnegative(), tokensOut: z.number().int().nonnegative() }),
  z.object({ type: z.literal("done") }),
]);

export type InferenceDelta = z.infer<typeof InferenceDeltaSchema>;

export interface WireToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

export interface WireToolCodec {
  readonly definitions: readonly WireToolDefinition[];
  resolveToolName(wireName: string): string;
}

export function createWireToolCodec(tools: readonly ToolDescriptor[]): WireToolCodec {
  const byWireName = new Map<string, string>();
  const definitions: WireToolDefinition[] = tools.map((tool, index) => {
    const wireName = `cw_tool_${index}`;
    byWireName.set(wireName, tool.name);
    return {
      name: wireName,
      description: `${tool.name}: ${tool.description}`,
      parameters: typeof tool.inputSchema === "object" && tool.inputSchema !== null
        ? tool.inputSchema
        : { type: "object", properties: {} },
    };
  });
  return {
    definitions,
    resolveToolName(wireName: string): string {
      return byWireName.get(wireName) ?? wireName;
    },
  };
}

const DEFAULT_MAX_LINE_BYTES = 2_000_000;
const encoder = new TextEncoder();

export async function* readLines(
  stream: ReadableStream<Uint8Array>,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
): AsyncGenerator<string> {
  if (!Number.isFinite(maxLineBytes) || maxLineBytes <= 0) {
    throw new Error("Maximum streaming line size must be positive and finite");
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let bufferBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const decoded = decoder.decode(value, { stream: !done });
      buffer += decoded;
      const lines = buffer.split(/\r?\n/);
      if (lines.length === 1) {
        bufferBytes += value?.byteLength ?? 0;
      } else {
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (encoder.encode(line).byteLength > maxLineBytes) {
            throw new Error("Streaming response line exceeded the size limit");
          }
          yield line;
        }
        bufferBytes = encoder.encode(buffer).byteLength;
      }
      if (bufferBytes > maxLineBytes) {
        const logical = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
        if (encoder.encode(logical).byteLength > maxLineBytes) {
          throw new Error("Streaming response line exceeded the size limit");
        }
      }
      if (done) {
        if (buffer) {
          if (encoder.encode(buffer).byteLength > maxLineBytes) {
            throw new Error("Streaming response line exceeded the size limit");
          }
          yield buffer;
        }
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function* readNdjson<T>(
  stream: ReadableStream<Uint8Array>,
  schema: z.ZodType<T>,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
): AsyncGenerator<T> {
  for await (const line of readLines(stream, maxLineBytes)) {
    if (!line.trim()) continue;
    yield schema.parse(JSON.parse(line));
  }
}

export async function* readSse(
  stream: ReadableStream<Uint8Array>,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
): AsyncGenerator<unknown> {
  let fields: string[] = [];
  for await (const line of readLines(stream, maxLineBytes)) {
    if (line.startsWith("data:")) fields.push(line.slice(5).replace(/^ /, ""));
    if (line === "" && fields.length) {
      const value = fields.join("\n");
      fields = [];
      if (value === "[DONE]") return;
      yield JSON.parse(value);
    }
  }
  if (fields.length && fields.join("\n") !== "[DONE]") yield JSON.parse(fields.join("\n"));
}

const usage = z.object({ prompt_tokens: z.number().optional(), completion_tokens: z.number().optional(),
  input_tokens: z.number().optional(), output_tokens: z.number().optional() });
const call = z.object({
  index: z.number().int().nonnegative().optional(), id: z.string().optional(),
  function: z.object({ name: z.string().optional(), arguments: z.unknown().optional() }).optional(),
  name: z.string().optional(), arguments: z.unknown().optional(),
});
const message = z.object({
  reasoning: z.string().nullish(), reasoning_content: z.string().nullish(),
  content: z.string().nullish(), tool_calls: z.array(call).optional(),
});
const chunk = z.object({
  error: z.unknown().optional(), response: z.string().optional(), usage: usage.optional(),
  tool_calls: z.array(call).optional(),
  choices: z.array(z.object({ delta: message.optional(), message: message.optional() })).optional(),
});

export async function* normalizeChatStream(items: AsyncIterable<unknown>): AsyncGenerator<InferenceDelta> {
  const tools = new Map<number, { id?: string; name: string; arguments: unknown }>();
  for await (const input of items) {
    const item = chunk.parse(input);
    if (item.error) throw new Error("Inference provider returned an error");
    const choice = item.choices?.[0];
    const delta = choice?.delta ?? choice?.message;
    const thought = delta?.reasoning_content ?? delta?.reasoning;
    const text = delta?.content ?? item.response;
    if (thought) yield { type: "thought", delta: thought };
    if (text) yield { type: "text", delta: text };
    for (const [i, part] of (delta?.tool_calls ?? item.tool_calls ?? []).entries()) {
      const index = part.index ?? i;
      const prior = tools.get(index) ?? { name: "", arguments: "" };
      const args = part.function?.arguments ?? part.arguments;
      tools.set(index, {
        id: part.id ?? prior.id,
        name: prior.name + (part.function?.name ?? part.name ?? ""),
        arguments: typeof args === "string" && typeof prior.arguments === "string" ? prior.arguments + args : args ?? prior.arguments,
      });
    }
    if (item.usage) yield { type: "usage", tokensIn: item.usage.prompt_tokens ?? item.usage.input_tokens ?? 0,
      tokensOut: item.usage.completion_tokens ?? item.usage.output_tokens ?? 0 };
  }
  for (const tool of tools.values()) if (tool.name) yield { type: "tool_call", ...tool, id: tool.id ?? crypto.randomUUID() };
  yield { type: "done" };
}
