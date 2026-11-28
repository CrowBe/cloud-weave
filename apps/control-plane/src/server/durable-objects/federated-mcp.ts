import { readSse, ToolDescriptorSchema } from "@cloud-weave/protocol";
import type { ToolDescriptor, ToolInvokeRequest } from "@cloud-weave/protocol";
import { z } from "zod";
import { ApiError } from "../storage.js";
import { localOrigin } from "../void-bindings.js";
import { normalizeToolName } from "./tool-catalog.js";

const serverSchema = z.object({
  url: z.url({ protocol: /^https?$/ }),
  source: z.enum(["cloud_saas", "edge"]),
  token: z.string().optional(),
  readOnlyTools: z.array(z.string()).default([]),
});
const listingSchema = z.object({
  tools: z.array(z.object({
    name: z.string().min(1).max(150), description: z.string().optional(), inputSchema: z.record(z.string(), z.unknown()),
    outputSchema: z.record(z.string(), z.unknown()).optional(),
  })).max(500),
  nextCursor: z.string().optional(),
});
const replySchema = z.object({ jsonrpc: z.literal("2.0"), id: z.number().optional(), result: z.json().optional(), error: z.unknown().optional() });
const protocolVersion = z.enum(["2025-03-26", "2025-06-18", "2025-11-25"]);

export class FederatedMcp {
  constructor(private readonly config?: string) {}

  private server(namespace: string) {
    const candidates = z.record(z.string(), serverSchema).parse(JSON.parse(this.config ?? "{}"));
    const server = Object.hasOwn(candidates, namespace) ? candidates[namespace] : undefined;
    if (!server) throw new ApiError(404, "MCP namespace is not configured");
    const url = new URL(server.url);
    if (url.username || url.password || (url.protocol !== "https:" && !localOrigin(server.url))) {
      throw new ApiError(400, "MCP endpoint must use HTTPS or a local loopback URL");
    }
    return server;
  }

  private async connect(namespace: string) {
    const server = this.server(namespace);
    let requestId = 0;
    const headers = new Headers({ "content-type": "application/json", accept: "application/json, text/event-stream" });
    if (server.token) headers.set("authorization", `Bearer ${server.token}`);
    const send = async (method: string, params: unknown, responseExpected = true): Promise<unknown> => {
      const id = responseExpected ? ++requestId : undefined;
      const response = await fetch(server.url, {
        method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(20_000),
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      if (!response.ok) throw new ApiError(502, "MCP server rejected the request");
      const sessionId = response.headers.get("mcp-session-id");
      if (sessionId) headers.set("mcp-session-id", sessionId);
      if (!responseExpected) return;
      if (response.headers.get("content-type")?.includes("text/event-stream") && response.body) {
        for await (const payload of readSse(response.body)) {
          const frame = replySchema.safeParse(payload);
          if (!frame.success || frame.data.id !== id) continue;
          if (frame.data.error) throw new ApiError(502, "MCP server returned an error");
          return frame.data.result;
        }
        throw new ApiError(502, "MCP server did not return a response");
      }
      const reply = replySchema.parse(await response.json());
      if (reply.error || reply.id !== id) throw new ApiError(502, "MCP server returned an error");
      return reply.result;
    };
    const info = z.object({ protocolVersion }).parse(await send("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cloud-weave", version: "0.1.0" },
    }));
    headers.set("mcp-protocol-version", info.protocolVersion);
    await send("notifications/initialized", undefined, false);
    const close = async () => {
      if (!headers.has("mcp-session-id")) return;
      await fetch(server.url, { method: "DELETE", headers, redirect: "error", signal: AbortSignal.timeout(1500) }).catch(() => undefined);
    };
    return { server, send, close };
  }

  async discover(namespace: string): Promise<{ remoteName: string; descriptor: ToolDescriptor }[]> {
    const { server, send, close } = await this.connect(namespace);
    const seen = new Set<string>();
    const result = [];
    let cursor: string | undefined;
    try {
      do {
        const page = listingSchema.parse(await send("tools/list", cursor ? { cursor } : {}));
        for (const tool of page.tools) {
          const name = normalizeToolName(namespace, tool.name);
          if (seen.has(name)) throw new ApiError(502, "MCP tool names collide after normalization");
          seen.add(name);
          result.push({ remoteName: tool.name, descriptor: ToolDescriptorSchema.parse({
            ...tool, name, description: tool.description ?? "", source: server.source,
            riskLevel: server.readOnlyTools.includes(tool.name) ? "low" : "high",
          }) });
          if (result.length >= 500) return result;
        }
        if (cursor && cursor === page.nextCursor) throw new ApiError(502, "MCP server repeated a listing cursor");
        cursor = page.nextCursor;
      } while (cursor);
      return result;
    } finally {
      await close();
    }
  }

  async invoke(namespace: string, remoteName: string, args: ToolInvokeRequest["arguments"], mayInvokeHighRisk: boolean) {
    const server = this.server(namespace);
    if (!mayInvokeHighRisk && !server.readOnlyTools.includes(remoteName)) {
      throw new ApiError(403, "External MCP tool requires approval under the routing policy");
    }
    const { send, close } = await this.connect(namespace);
    try {
      const result = z.json().parse(await send("tools/call", { name: remoteName, arguments: args }));
      if (JSON.stringify(result).length > 400_000) throw new ApiError(502, "MCP result exceeded the size limit");
      if (z.object({ isError: z.literal(true) }).safeParse(result).success) throw new ApiError(502, "External MCP tool returned an error");
      return result;
    } finally {
      await close();
    }
  }
}
