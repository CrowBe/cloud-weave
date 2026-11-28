import { deviceToolCatalog, ToolDescriptorSchema } from "@cloud-weave/protocol";
import type { ToolDescriptor, ToolInvokeRequest, ToolSearchResult } from "@cloud-weave/protocol";
import { z } from "zod";
import { ApiError } from "../storage.js";
import { resolveRuntimeMode } from "../void-bindings.js";
import type { ControlPlaneEnv } from "../void-bindings.js";
import { FederatedMcp } from "./federated-mcp.js";

const EMBEDDING_MODEL = "@cf/baai/bge-small-en-v1.5";
const embeddingResult = z.object({ data: z.array(z.array(z.number())) });
const DIMENSIONS = 384;

export type CustomToolInput =
  | ToolDescriptor
  | (Omit<ToolDescriptor, "name"> & { namespace: string; toolName: string });

export function normalizeToolName(namespace: string, name: string): string {
  const normalize = (value: string) => value.toLowerCase().trim().replace(/[^a-z0-9_-]+/g, "_").replace(/^[^a-z]+/, "");
  return `${normalize(namespace)}.${normalize(name).padEnd(2, "_")}`;
}

export function localEmbedding(value: string): number[] {
  const vector = Array<number>(DIMENSIONS).fill(0);
  for (const word of value.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    for (const token of [word, ...Array.from({ length: Math.max(0, word.length - 2) }, (_, i) => word.slice(i, i + 3))]) {
      let hash = 2166136261;
      for (const letter of token) hash = Math.imul(hash ^ letter.charCodeAt(0), 16777619);
      const index = (hash >>> 0) % DIMENSIONS;
      vector[index] = (vector[index] ?? 0) + 1;
    }
  }
  return vector;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let magnitudeA = 0;
  let magnitudeB = 0;
  for (const [i, y] of b.entries()) {
    const x = a[i] ?? 0;
    dot += x * y;
    magnitudeA += x * x;
    magnitudeB += y * y;
  }
  return magnitudeA && magnitudeB ? dot / Math.sqrt(magnitudeA * magnitudeB) : 0;
}

interface SavedToolRow {
  id: string;
  text: string;
  tool: ToolDescriptor;
}

export class ToolCatalog {
  private readonly mcp: FederatedMcp;

  constructor(
    private readonly sql: SqlStorage,
    private readonly env: ControlPlaneEnv,
    private readonly transactionSync: <T>(apply: () => T) => T = (apply) => apply(),
  ) {
    this.mcp = new FederatedMcp(env.CLOUD_WEAVE_MCP_SERVERS);
  }

  async registerCustom(input: CustomToolInput): Promise<ToolDescriptor> {
    const candidate = "namespace" in input
      ? { ...input, name: normalizeToolName(input.namespace, input.toolName) }
      : input;
    const tool = ToolDescriptorSchema.parse(candidate);
    if (tool.source === "device" || tool.nodeId !== undefined) {
      throw new ApiError(403, "Device tools are supplied by the harness catalog");
    }
    if (this.sql.exec("SELECT name FROM mcp_tool_routes WHERE name = ?", tool.name).toArray().length) {
      throw new ApiError(409, "Tool is already managed by an MCP namespace");
    }
    const saved = this.upsertRow(tool);
    await this.upsertVectors([saved]);
    return tool;
  }

  async syncDeviceTools(
    nodeId: string,
    descriptors: readonly ToolDescriptor[] = deviceToolCatalog(nodeId),
    options: { indexRemote?: boolean } = {},
  ): Promise<ToolDescriptor[]> {
    const parsed = descriptors.map((descriptor) => ToolDescriptorSchema.parse({ ...descriptor, nodeId }));
    const saved = this.transactionSync(() => {
      this.sql.exec("DELETE FROM tools WHERE json_extract(data, '$.nodeId') = ?", nodeId);
      return parsed.map((tool) => this.upsertRow(tool));
    });
    if (options.indexRemote ?? true) {
      await this.upsertVectors(saved);
    }
    return parsed;
  }

  async syncMcpNamespace(namespace: string): Promise<ToolDescriptor[]> {
    const discovered = await this.mcp.discover(namespace);
    const saved = this.transactionSync(() => {
      const removed = this.sql.exec<{ name: string }>(
        "SELECT name FROM mcp_tool_routes WHERE namespace = ?",
        namespace,
      ).toArray();
      for (const { name } of removed) {
        this.sql.exec("DELETE FROM tools WHERE id = ?", JSON.stringify(["", name]));
      }
      this.sql.exec("DELETE FROM mcp_tool_routes WHERE namespace = ?", namespace);
      const rows: SavedToolRow[] = [];
      for (const { descriptor, remoteName } of discovered) {
        this.sql.exec("INSERT INTO mcp_tool_routes VALUES (?, ?, ?)", descriptor.name, namespace, remoteName);
        rows.push(this.upsertRow(descriptor));
      }
      return rows;
    });
    await this.upsertVectors(saved);
    return discovered.map(({ descriptor }) => descriptor);
  }

  pruneStaleForReset(liveDeviceIds: ReadonlySet<string>): void {
    this.sql.exec("DELETE FROM mcp_tool_routes");
    const existing = this.sql.exec<{ id: string; node_id: string | null }>(
      "SELECT id, json_extract(data, '$.nodeId') AS node_id FROM tools",
    ).toArray();
    for (const row of existing) {
      if (!row.node_id || !liveDeviceIds.has(row.node_id)) {
        this.sql.exec("DELETE FROM tools WHERE id = ?", row.id);
      }
    }
  }

  async search(query: string, limit = 12): Promise<ToolSearchResult[]> {
    const items = this.sql.exec<{ id: string; data: string; embedding: string; indexed: number }>(
      "SELECT id, data, embedding, indexed FROM tools",
    ).toArray();
    const fallback = localEmbedding(query);
    const scores = new Map<string, number>();
    try {
      if (items.some((row) => row.indexed) && this.env.TOOL_VECTOR_INDEX) {
        const vector = (await this.embed([query]))?.[0];
        if (vector) {
          const results = await this.env.TOOL_VECTOR_INDEX.query(vector, {
            topK: Math.min(50, limit * 4),
            returnMetadata: "all",
          });
          for (const match of results.matches) {
            const id = match.metadata?.toolId;
            if (typeof id === "string") scores.set(id, match.score);
          }
        }
      }
    } catch {
      // Rank from SQLite embeddings when the remote vector index cannot answer.
    }
    return items.map(({ id, data, embedding, indexed }) => ({
      tool: ToolDescriptorSchema.parse(JSON.parse(data)),
      score: (indexed ? scores.get(id) : undefined) ?? cosineSimilarity(fallback, z.array(z.number()).parse(JSON.parse(embedding))),
    }))
      .sort((a, b) =>
        b.score - a.score ||
        a.tool.name.localeCompare(b.tool.name) ||
        (a.tool.nodeId ?? "").localeCompare(b.tool.nodeId ?? ""),
      )
      .slice(0, limit);
  }

  async invokeExternal(
    request: ToolInvokeRequest,
    options: { requireApproval: boolean; mayInvokeHighRisk: boolean },
  ) {
    const [remote] = this.sql.exec<{ namespace: string; remote_name: string }>(
      "SELECT namespace, remote_name FROM mcp_tool_routes WHERE name = ?",
      request.toolName,
    ).toArray();
    if (!remote) throw new ApiError(404, "Tool execution endpoint is unavailable");
    if (options.requireApproval) {
      throw new ApiError(403, "External MCP tool requires approval under the routing policy");
    }
    return this.mcp.invoke(remote.namespace, remote.remote_name, request.arguments, options.mayInvokeHighRisk);
  }

  private upsertRow(descriptor: ToolDescriptor): SavedToolRow {
    const tool = ToolDescriptorSchema.parse(descriptor);
    const id = JSON.stringify([tool.nodeId ?? "", tool.name]);
    const text = `${tool.name} ${tool.description}`;
    this.sql.exec(
      "INSERT INTO tools VALUES (?, ?, ?, 0) ON CONFLICT(id) DO UPDATE SET data=excluded.data, embedding=excluded.embedding, indexed=0",
      id,
      JSON.stringify(tool),
      JSON.stringify(localEmbedding(text)),
    );
    return { id, text, tool };
  }

  private async embed(text: string[]): Promise<number[][] | undefined> {
    if (!this.env.AI || resolveRuntimeMode(this.env).mockInference) return undefined;
    const result = embeddingResult.parse(await this.env.AI.run(EMBEDDING_MODEL, { text }));
    return result.data;
  }

  private async upsertVectors(items: readonly SavedToolRow[]): Promise<void> {
    const index = this.env.TOOL_VECTOR_INDEX;
    if (!index || !items.length) return;
    for (let offset = 0; offset < items.length; offset += 32) {
      const batch = items.slice(offset, offset + 32);
      try {
        const vectors = await this.embed(batch.map(({ text }) => text));
        if (!vectors || vectors.length !== batch.length) return;
        const entries = await Promise.all(batch.map(async (item, i) => ({
          id: await this.vectorId(item.id),
          values: vectors[i] ?? [],
          metadata: { toolId: item.id.slice(0, 1000) },
        })));
        await index.upsert(entries);
        for (const item of batch) {
          this.sql.exec("UPDATE tools SET indexed = 1 WHERE id = ? AND data = ?", item.id, JSON.stringify(item.tool));
        }
      } catch {
        // The comparable local embeddings remain available.
        return;
      }
    }
  }

  private async vectorId(id: string): Promise<string> {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)));
    return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
}
