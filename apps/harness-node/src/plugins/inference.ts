import { createWireToolCodec, normalizeChatStream, readSse } from "@cloud-weave/protocol";
import type { InferenceDelta, WsFrame } from "@cloud-weave/protocol";
import { z } from "zod";
import { runHeadlessCli, runProcess } from "./process.js";
import type { CommandRunner } from "./process.js";

export type InferenceRequestFrame = Extract<WsFrame, { type: "inference_request" }>;
export type ModelEndpoint = { kind: "ollama" | "mlx" | "vllm"; url: string };

const modelList = z.object({ data: z.array(z.object({ id: z.string().min(1).max(200) })).max(2000) });
const ollamaPsSchema = z.object({ models: z.array(z.object({ name: z.string().min(1), size_vram: z.number() })) });

function modelApi(value: string): string {
  const endpoint = new URL(z.url({ protocol: /^https?$/ }).parse(value));
  if (endpoint.username || endpoint.password) throw new Error("Embedded model endpoint credentials are unsupported");
  if (endpoint.pathname === "/") endpoint.pathname = "/v1";
  return endpoint.href.replace(/\/$/, "");
}

export function modelEndpoints(env: NodeJS.ProcessEnv = process.env): ModelEndpoint[] {
  const result: ModelEndpoint[] = [{ kind: "ollama", url: modelApi(env.CLOUD_WEAVE_OLLAMA_URL ?? "http://127.0.0.1:11434/v1") }];
  if (env.CLOUD_WEAVE_MLX_URL) result.push({ kind: "mlx", url: modelApi(env.CLOUD_WEAVE_MLX_URL) });
  if (env.CLOUD_WEAVE_VLLM_URL) result.push({ kind: "vllm", url: modelApi(env.CLOUD_WEAVE_VLLM_URL) });
  return result;
}

export class LocalInferencePlugin {
  private models = new Map<string, ModelEndpoint>();

  constructor(
    private readonly endpoints: readonly ModelEndpoint[] = modelEndpoints(),
    private readonly request: typeof fetch = fetch,
    private readonly runner: CommandRunner = runProcess,
  ) {}

  async probe(): Promise<string[]> {
    const reports = await Promise.all(this.endpoints.map(async (endpoint) => {
      try {
        const response = await this.request(`${endpoint.url}/models`, { signal: AbortSignal.timeout(1800), redirect: "error" });
        if (!response.ok) return [];
        return modelList.parse(await response.json()).data.map(({ id }) => [id, endpoint] as const);
      } catch {
        return [];
      }
    }));
    this.models = new Map(reports.flat());
    return [...this.models.keys()];
  }

  async loadedModels(): Promise<string[]> {
    const ollama = this.endpoints.find((endpoint) => endpoint.kind === "ollama");
    if (!ollama) return [];
    try {
      const response = await this.request(new URL("/api/ps", ollama.url).href, {
        signal: AbortSignal.timeout(1200),
        redirect: "error",
      });
      if (!response.ok) return [];
      return ollamaPsSchema.parse(await response.json()).models
        .filter((entry) => entry.size_vram > 0)
        .map(({ name }) => name);
    } catch {
      return [];
    }
  }

  async *stream(frame: InferenceRequestFrame, root: string, signal: AbortSignal): AsyncGenerator<InferenceDelta> {
    if (frame.provider === "gemini" || frame.provider === "codex") {
      const prompt = frame.messages.map(({ role, content }) => `${role}: ${content}`).join("\n").slice(-65_536);
      const { text } = await runHeadlessCli(frame.provider, { prompt }, root, signal, undefined, this.runner);
      yield { type: "text", delta: text };
      yield { type: "done" };
      return;
    }
    if (!this.models.has(frame.model)) await this.probe();
    const endpoint = this.models.get(frame.model);
    if (!endpoint) throw new Error("Requested model is missing from the local inference endpoints");
    const codec = frame.tools?.length ? createWireToolCodec(frame.tools) : undefined;
    const tools = codec?.definitions.map((definition) => ({ type: "function", function: definition }));
    const response = await this.request(`${endpoint.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      body: JSON.stringify({ model: frame.model, messages: frame.messages, stream: true, ...(tools?.length ? { tools } : {}) }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
    });
    if (!response.ok || !response.body) throw new Error(`Local inference failed (${response.status})`);
    for await (const delta of normalizeChatStream(readSse(response.body))) {
      if (codec && delta.type === "tool_call") {
        yield { ...delta, name: codec.resolveToolName(delta.name) };
      } else {
        yield delta;
      }
    }
  }
}
