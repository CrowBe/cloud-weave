import { describe, expect, test } from "vitest";
import { z } from "zod";
import {
  InferenceDeltaSchema, createWireToolCodec, deviceToolCatalog,
  normalizeChatStream, readLines, readNdjson, readSse,
} from "../src/index.js";
import type { InferenceDelta, ToolDescriptor } from "../src/index.js";

const encoder = new TextEncoder();

function streamFromChunks(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[index++];
      if (next !== undefined) controller.enqueue(next);
      else controller.close();
    },
  });
}

function splitBytes(bytes: Uint8Array, size: number): Uint8Array[] {
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += size) {
    parts.push(bytes.subarray(offset, offset + size));
  }
  return parts;
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

describe("readLines", () => {
  test("handles LF, CRLF split across chunk boundaries, and multi-byte UTF-8 split byte-by-byte", async () => {
    const payload = "first 🧵\r\nsecond 日本語\nthird 🚀";
    const bytes = encoder.encode(payload);
    expect(await collect(readLines(streamFromChunks(splitBytes(bytes, 1))))).toEqual([
      "first 🧵",
      "second 日本語",
      "third 🚀",
    ]);
    expect(await collect(readLines(streamFromChunks([bytes])))).toEqual([
      "first 🧵",
      "second 日本語",
      "third 🚀",
    ]);
  });

  test("enforces line size limits across both multi-chunk and single-chunk streams", async () => {
    const oversized = encoder.encode("x".repeat(2_000_001));
    await expect(collect(readLines(streamFromChunks(splitBytes(oversized, 65_536)))))
      .rejects.toThrow(/size limit/);

    const singleChunkOversizedLine = encoder.encode(`${"a".repeat(33)}\nok\n`);
    await expect(collect(readLines(streamFromChunks([singleChunkOversizedLine]), 32)))
      .rejects.toThrow(/size limit/);

    // Exact boundary with CRLF split across chunks passes
    const exactCrlf = [encoder.encode("abcd\r"), encoder.encode("\nefgh")];
    expect(await collect(readLines(streamFromChunks(exactCrlf), 4))).toEqual(["abcd", "efgh"]);

    await expect(collect(readLines(streamFromChunks([]), 0))).rejects.toThrow(/positive/);
  });
});

describe("readNdjson", () => {
  const ItemSchema = z.object({ id: z.number().int(), text: z.string() });

  test("skips empty lines and validates records with the supplied Zod schema", async () => {
    const text = '\n{"id":1,"text":"hello 🧵"}\r\n   \n{"id":2,"text":"world"}\n';
    const items = await collect(readNdjson(streamFromChunks(splitBytes(encoder.encode(text), 3)), ItemSchema));
    expect(items).toEqual([
      { id: 1, text: "hello 🧵" },
      { id: 2, text: "world" },
    ]);
  });

  test("rejects malformed JSON, schema violations, and oversized lines", async () => {
    await expect(collect(readNdjson(streamFromChunks([encoder.encode("{broken\n")]), ItemSchema)))
      .rejects.toThrow(SyntaxError);
    await expect(collect(readNdjson(streamFromChunks([encoder.encode('{"id":"bad","text":"x"}\n')]), ItemSchema)))
      .rejects.toThrow();
    await expect(collect(readNdjson(streamFromChunks([encoder.encode('{"id":1,"text":"1234567890"}\n')]), ItemSchema, 10)))
      .rejects.toThrow(/size limit/);
  });
});

describe("readSse", () => {
  test("reassembles multi-line data events, stops at [DONE], and parses trailing payloads", async () => {
    const sse = [
      ": keepalive comment",
      "event: message",
      'data: {"choices":[{"delta":{"content":"hi"}}]}',
      "",
      "data: {",
      'data:   "choices": [{"delta": {"content": "there"}}]',
      "data: }",
      "",
      "data: [DONE]",
      "",
      'data: {"ignored":true}',
      "",
    ].join("\r\n");

    const parsed = await collect(readSse(streamFromChunks(splitBytes(encoder.encode(sse), 5))));
    expect(parsed).toEqual([
      { choices: [{ delta: { content: "hi" } }] },
      { choices: [{ delta: { content: "there" } }] },
    ]);

    const trailing = 'data: {"response":"tail"}';
    expect(await collect(readSse(streamFromChunks([encoder.encode(trailing)])))).toEqual([
      { response: "tail" },
    ]);
  });
});

describe("normalizeChatStream", () => {
  test("accumulates thoughts, text, incremental tool calls, usage, and terminates with done", async () => {
    async function* source() {
      yield { choices: [{ delta: { reasoning_content: "plan " } }] };
      yield { choices: [{ delta: { reasoning: "step" } }] };
      yield { choices: [{ delta: { content: "Hello " } }] };
      yield { response: "world" };
      yield {
        choices: [{
          delta: {
            tool_calls: [
              { index: 0, id: "call-1", function: { name: "cw_tool_", arguments: '{"path":' } },
              { index: 1, function: { name: "cw_tool_1", arguments: { ok: true } } },
            ],
          },
        }],
      };
      yield {
        choices: [{
          delta: {
            tool_calls: [
              { index: 0, function: { name: "0", arguments: '"README.md"}' } },
            ],
          },
        }],
      };
      yield { usage: { prompt_tokens: 10, completion_tokens: 20 } };
      yield { usage: { input_tokens: 3, output_tokens: 4 } };
    }

    const deltas = await collect(normalizeChatStream(source()));
    for (const delta of deltas) {
      expect(InferenceDeltaSchema.parse(delta)).toEqual(delta);
    }

    const toolCalls = deltas.filter((d): d is Extract<InferenceDelta, { type: "tool_call" }> => d.type === "tool_call");
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0]).toEqual({ type: "tool_call", id: "call-1", name: "cw_tool_0", arguments: '{"path":"README.md"}' });
    expect(toolCalls[1]).toMatchObject({ type: "tool_call", name: "cw_tool_1", arguments: { ok: true } });
    expect(toolCalls[1]?.id.length).toBeGreaterThan(0);

    expect(deltas.filter((d) => d.type !== "tool_call")).toEqual([
      { type: "thought", delta: "plan " },
      { type: "thought", delta: "step" },
      { type: "text", delta: "Hello " },
      { type: "text", delta: "world" },
      { type: "usage", tokensIn: 10, tokensOut: 20 },
      { type: "usage", tokensIn: 3, tokensOut: 4 },
      { type: "done" },
    ]);
  });

  test("throws when the provider chunk reports an error", async () => {
    async function* bad() {
      yield { error: { message: "rate limited" } };
    }
    await expect(collect(normalizeChatStream(bad()))).rejects.toThrow(/provider returned an error/);
  });
});

describe("createWireToolCodec", () => {
  test("projects tool descriptors to cw_tool_N wire names and resolves round-trips", () => {
    const custom: ToolDescriptor = {
      name: "edge.ping",
      description: "Ping edge",
      source: "edge",
      inputSchema: true,
      riskLevel: "low",
    };
    const tools = [...deviceToolCatalog("node-1").slice(0, 2), custom];
    const codec = createWireToolCodec(tools);

    expect(codec.definitions).toHaveLength(3);
    expect(codec.definitions[0]).toMatchObject({
      name: "cw_tool_0",
      description: "fs.read: Read a UTF-8 file",
    });
    expect(codec.definitions[2]).toEqual({
      name: "cw_tool_2",
      description: "edge.ping: Ping edge",
      parameters: { type: "object", properties: {} },
    });

    expect(codec.resolveToolName("cw_tool_0")).toBe("fs.read");
    expect(codec.resolveToolName("cw_tool_1")).toBe("fs.write");
    expect(codec.resolveToolName("cw_tool_2")).toBe("edge.ping");
    expect(codec.resolveToolName("unmapped.tool")).toBe("unmapped.tool");
  });
});
