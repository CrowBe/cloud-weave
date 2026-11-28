import {
  createWireToolCodec, decodeBase64Url, InferenceDeltaSchema, normalizeChatStream, readNdjson, readSse,
} from "@cloud-weave/protocol";
import type { InferenceDelta, RoutingDecision, SessionMessage, ToolDescriptor } from "@cloud-weave/protocol";
import { z } from "zod";
import { resolveRuntimeMode, workspace } from "../void-bindings.js";
import type { ControlPlaneEnv } from "../void-bindings.js";

export interface InferenceInput {
  decision: RoutingDecision;
  messages: readonly SessionMessage[];
  tools: readonly ToolDescriptor[];
  leaseJwt?: string;
  followUp?: boolean;
}

function codexAccount(accessToken: string): string | undefined {
  try {
    const payload = accessToken.split(".")[1];
    if (!payload) return undefined;
    const auth = z.object({ "https://api.openai.com/auth": z.object({ chatgpt_account_id: z.string() }) });
    const parsed = auth.safeParse(JSON.parse(new TextDecoder().decode(decodeBase64Url(payload))));
    return parsed.data?.["https://api.openai.com/auth"].chatgpt_account_id;
  } catch {
    return undefined;
  }
}

async function* one(value: unknown) {
  yield value;
}

const responseDelta = z.object({
  type: z.string(),
  delta: z.string().optional(),
  item: z.object({
    type: z.string(),
    call_id: z.string().optional(),
    name: z.string().optional(),
    arguments: z.string().optional(),
  }).optional(),
  response: z.object({
    usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }).nullish(),
  }).optional(),
});

export class UnifiedInferenceProvider {
  constructor(private readonly env: ControlPlaneEnv) {}

  async *stream(input: InferenceInput): AsyncGenerator<InferenceDelta> {
    if (resolveRuntimeMode(this.env).mockInference) {
      yield { type: "thought", delta: "Inspecting the selected node. " };
      yield { type: "thought", delta: "Checking capability access." };
      yield { type: "text", delta: "The demo will write a file on the selected node." };
      if (!input.followUp && input.decision.nodeId) {
        yield {
          type: "tool_call",
          id: "demo-write",
          name: "fs.writ",
          arguments: "{pth: 'cloud-weave-demo.txt', content: 'Cloud Weave verified',}",
        };
      }
      yield { type: "usage", tokensIn: 12, tokensOut: 18 };
      yield { type: "done" };
      return;
    }
    const { decision, tools } = input;
    const { provider, nodeId, model } = decision;
    const messages = input.messages.map(({ role, content }) => ({
      role: role === "tool" ? ("user" as const) : role,
      content,
    }));
    const codec = createWireToolCodec(tools);
    const functions = codec.definitions.map((definition) => ({ type: "function", function: definition }));
    let feed: AsyncIterable<InferenceDelta>;
    if (provider === "local_node" || (provider === "gemini" && nodeId)) {
      if (!nodeId || !input.leaseJwt) throw new Error("Node inference requires an approved inference lease");
      const stream = await this.env.DEVICE_NODE_DO.getByName(nodeId).streamInference({
        leaseJwt: input.leaseJwt,
        provider,
        model,
        messages,
        encoding: "ndjson",
        tools: [...tools],
      });
      feed = readNdjson(stream, InferenceDeltaSchema);
    } else if (provider === "workers_ai") {
      if (!this.env.AI) throw new Error("Workers AI is unavailable");
      const output: unknown = await this.env.AI.run(
        model as keyof AiModels,
        { messages, tools: functions, stream: true, max_tokens: 1024 },
        this.env.AI_GATEWAY_ID ? { gateway: { id: this.env.AI_GATEWAY_ID } } : undefined,
      );
      feed = normalizeChatStream(output instanceof ReadableStream ? readSse(output) : one(output));
    } else if (provider === "gemini") {
      const token = await workspace(this.env).inferenceCredential("gemini");
      if (!token) throw new Error("Gemini is disconnected");
      const response = await this.fetchStream(
        "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        token.access_token,
        { model, messages, tools: functions, stream: true },
      );
      feed = normalizeChatStream(readSse(response));
    } else {
      const token = await workspace(this.env).inferenceCredential("codex");
      if (!token) throw new Error("Codex is disconnected");
      const account = token.account_id ?? codexAccount(token.access_token);
      const instructions = messages.filter(({ role }) => role === "system").map(({ content }) => content).join("\n");
      const response = await this.fetchStream(
        "https://chatgpt.com/backend-api/codex/responses",
        token.access_token,
        {
          model,
          store: false,
          stream: true,
          instructions: instructions || "You are the Cloud Weave assistant.",
          input: messages.filter(({ role }) => role !== "system"),
          tools: codec.definitions.map((definition) => ({ type: "function", ...definition })),
        },
        account ? { "chatgpt-account-id": account } : {},
      );
      feed = this.codexFeed(response);
    }
    for await (const event of feed) {
      if (event.type === "tool_call") yield { ...event, name: codec.resolveToolName(event.name) };
      else yield event;
    }
  }

  private async fetchStream(url: string, token: string, body: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
    if (!response.ok || !response.body) throw new Error(`Inference provider rejected the request (${response.status})`);
    return response.body;
  }

  private async *codexFeed(stream: ReadableStream<Uint8Array>): AsyncGenerator<InferenceDelta> {
    for await (const value of readSse(stream)) {
      const event = responseDelta.parse(value);
      if (event.type === "response.output_text.delta" && event.delta) yield { type: "text", delta: event.delta };
      if (event.type === "response.reasoning_summary_text.delta" && event.delta) yield { type: "thought", delta: event.delta };
      if (event.type === "response.output_item.done" && event.item?.type === "function_call" && event.item.name) {
        yield {
          type: "tool_call",
          id: event.item.call_id ?? crypto.randomUUID(),
          name: event.item.name,
          arguments: event.item.arguments ?? "",
        };
      }
      if (event.type === "response.failed" || event.type === "error") throw new Error("Codex inference failed");
      if (event.type === "response.completed" && event.response?.usage) {
        yield {
          type: "usage",
          tokensIn: event.response.usage.input_tokens,
          tokensOut: event.response.usage.output_tokens,
        };
      }
    }
    yield { type: "done" };
  }
}
