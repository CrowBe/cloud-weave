import type { InferenceDelta, ToolDescriptor } from "@cloud-weave/protocol";
import { expect, test, vi } from "vitest";
import { UnifiedInferenceProvider } from "../src/server/inference/unified-provider.js";
import type { ControlPlaneEnv } from "../src/server/void-bindings.js";

const tool: ToolDescriptor = { name: "fs.read", description: "Read a file", inputSchema: true, riskLevel: "medium", source: "device", nodeId: "node" };
const messages = [{ id: "first", role: "user" as const, content: "Please read the file.", createdAtMs: 0 }];

async function collect(feed: AsyncIterable<InferenceDelta>) {
  const result: InferenceDelta[] = [];
  for await (const event of feed) result.push(event);
  return result;
}

function sse(...items: object[]) {
  return new Response(items.map((item) => "data: " + JSON.stringify(item) + "\n\n").join("") + "data: [DONE]\n\n");
}

test("normalizes Workers AI streaming responses and wires the AI Gateway", async () => {
  const run = vi.fn(async () => sse(
    { response: "hello" },
    { tool_calls: [{ id: "called", name: "cw_tool_0", arguments: { path: "file" } }] },
    { usage: { prompt_tokens: 3, completion_tokens: 2 } },
  ).body);
  const env = { AI: { run }, AI_GATEWAY_ID: "test-gateway" } as unknown as ControlPlaneEnv;
  const events = await collect(new UnifiedInferenceProvider(env).stream({
    decision: { provider: "workers_ai", reason: "test", model: "@cf/meta/llama-3.2-3b-instruct" }, messages, tools: [tool],
  }));
  expect(events).toContainEqual({ type: "tool_call", id: "called", name: "fs.read", arguments: { path: "file" } });
  expect(events).toContainEqual({ type: "usage", tokensIn: 3, tokensOut: 2 });
  expect(run).toHaveBeenCalledWith("@cf/meta/llama-3.2-3b-instruct", expect.objectContaining({ stream: true }), { gateway: { id: "test-gateway" } });
});

test("normalizes Codex OAuth and Gemini OAuth streams without returning vault credentials", async () => {
  const fetchMock = vi.fn(async (url: string) => url.includes("chatgpt.com") ? sse(
    { type: "response.reasoning_summary_text.delta", delta: "thinking" },
    { type: "response.output_text.delta", delta: "codex response" },
    { type: "response.output_item.done", item: { type: "function_call", call_id: "codex-call", name: "cw_tool_0", arguments: "{}" } },
    { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 3 } } },
  ) : sse({ choices: [{ delta: { content: "gemini response" } }] }));
  const credentials = { access_token: "unit-test-token", account_id: "unit-test-account" };
  const env = { WORKSPACE_DO: { getByName: () => ({ inferenceCredential: async () => credentials }) } } as unknown as ControlPlaneEnv;
  vi.stubGlobal("fetch", fetchMock);
  try {
    const provider = new UnifiedInferenceProvider(env);
    const codex = await collect(provider.stream({ decision: { provider: "codex", model: "codex-model", reason: "test" }, tools: [tool], messages }));
    expect(codex.map(({ type }) => type)).toEqual(["thought", "text", "tool_call", "usage", "done"]);
    expect(codex[2]).toMatchObject({ name: "fs.read" });
    const gemini = await collect(provider.stream({ decision: { provider: "gemini", model: "gemini-model", reason: "test" }, tools: [], messages }));
    expect(gemini).toEqual([{ type: "text", delta: "gemini response" }, { type: "done" }]);
    expect(JSON.stringify({ codex, gemini })).not.toContain(credentials.access_token);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("uses node inference for headless Gemini and requires an inference lease", async () => {
  const streamInference = vi.fn(async () => new Response('{"type":"text","delta":"from node"}\n{"type":"done"}\n').body);
  const env = { DEVICE_NODE_DO: { getByName: () => ({ streamInference }) } } as unknown as ControlPlaneEnv;
  const provider = new UnifiedInferenceProvider(env);
  const decision = { provider: "gemini" as const, nodeId: "node", reason: "test", model: "gemini-model" };
  await expect(collect(provider.stream({ decision, messages, tools: [] }))).rejects.toThrow("approved inference lease");
  const events = await collect(provider.stream({ decision, messages, tools: [], leaseJwt: "local-test-lease" }));
  expect(events).toEqual([{ type: "text", delta: "from node" }, { type: "done" }]);
  expect(streamInference).toHaveBeenCalledWith(expect.objectContaining({ provider: "gemini", encoding: "ndjson" }));
});
