import { z } from "zod";
import { decodeBase64Url, encodeBase64Url } from "../crypto/base64url.js";
import { CapabilityLeaseSchema, DeviceHardwareStateSchema } from "./device.js";
import { ProviderIdSchema } from "./providers.js";
import { ToolDescriptorSchema, ToolInvokeRequestSchema, ToolInvokeResultSchema } from "./tools.js";

const id = z.string().min(1);
const timestampMs = z.number().int().nonnegative();
const sequence = z.number().int().nonnegative();
const stream = { streamId: id, sequence, delta: z.string(), done: z.boolean() };

export const WsFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), deviceId: id, version: id }),
  z.object({ type: z.literal("auth_challenge"), nonce: id, expiresAtMs: timestampMs }),
  z.object({ type: z.literal("auth_response"), deviceId: id, signature: id }),
  z.object({ type: z.literal("auth_ok"), deviceId: id, sessionId: id }),
  z.object({ type: z.literal("heartbeat"), deviceId: id, timestampMs }),
  z.object({ type: z.literal("telemetry"), deviceId: id, hardware: DeviceHardwareStateSchema }),
  z.object({ type: z.literal("tool_invoke"), streamId: id, leaseId: id.optional(), request: ToolInvokeRequestSchema }),
  z.object({ type: z.literal("tool_chunk"), ...stream }),
  z.object({ type: z.literal("tool_result"), streamId: id, result: ToolInvokeResultSchema }),
  z.object({
    type: z.literal("inference_request"), streamId: id, leaseId: id.optional(), model: id,
    provider: ProviderIdSchema.optional(),
    encoding: z.literal("ndjson").optional(),
    tools: z.array(ToolDescriptorSchema).max(32).optional(),
    messages: z.array(z.object({
      role: z.enum(["system", "user", "assistant", "tool"]), content: z.string(),
    })),
  }),
  z.object({ type: z.literal("inference_chunk"), ...stream }),
  z.object({ type: z.literal("lease_push"), lease: CapabilityLeaseSchema, token: id }),
  z.object({ type: z.literal("lease_revoke"), leaseId: id }),
  z.object({ type: z.literal("error"), streamId: id.optional(), code: id, message: id }),
]);

export type WsFrame = z.infer<typeof WsFrameSchema>;

/** Maximum decoded payload bytes in a transport envelope. */
export const CHUNK_MAX_BYTES = 16384;
export const TRANSPORT_ENVELOPE_MAX_BYTES = 24_000;
export const FRAME_MAX_BYTES = 1024 * 1024;
export const FRAME_TTL_MS = 30_000;
export const WS_KEEPALIVE_PING = "ping";
export const WS_KEEPALIVE_PONG = "pong";
export const AUTH_CHALLENGE_TTL_MS = 15_000;
export const WS_HEARTBEAT_INTERVAL_MS = 15_000;
export const WS_LIVENESS_TIMEOUT_MS = 45_000;
const maxChunks = FRAME_MAX_BYTES / CHUNK_MAX_BYTES;
const maxPendingFrames = 64;
const maxCompletedFrames = 4096;

export const ChunkedFrameSchema = z.strictObject({
  type: z.literal("chunk"),
  frameId: id.max(128),
  sequence,
  total: z.number().int().min(1).max(maxChunks),
  sha256: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  data: z.string().min(1).max(Math.ceil(CHUNK_MAX_BYTES * 4 / 3)),
});

export type ChunkedFrame = z.infer<typeof ChunkedFrameSchema>;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return encodeBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

export async function encodeChunkedFrames(frame: WsFrame, frameId = crypto.randomUUID().toString()): Promise<ChunkedFrame[]> {
  const bytes = encoder.encode(JSON.stringify(WsFrameSchema.parse(frame)));
  if (bytes.length > FRAME_MAX_BYTES) throw new Error("Frame exceeds maximum size");
  const total = Math.ceil(bytes.length / CHUNK_MAX_BYTES);
  const sha256 = await digest(bytes);
  const chunks: ChunkedFrame[] = [];
  for (let sequence = 0; sequence < total; sequence++) {
    const offset = sequence * CHUNK_MAX_BYTES;
    chunks.push(ChunkedFrameSchema.parse({
      type: "chunk", frameId, sequence, total, sha256,
      data: encodeBase64Url(bytes.subarray(offset, offset + CHUNK_MAX_BYTES)),
    }));
  }
  return chunks;
}

interface PartialFrame {
  total: number;
  sha256: string;
  expiresAt: number;
  chunks: Uint8Array<ArrayBuffer>[];
  size: number;
}

export class FrameReassembler {
  readonly #pending = new Map<string, PartialFrame>();
  readonly #completed = new Map<string, number>();

  constructor(
    private readonly options: { ttlMs?: number; now?: () => number } = {},
  ) {
    const ttl = options.ttlMs ?? FRAME_TTL_MS;
    if (!Number.isFinite(ttl) || ttl <= 0) throw new Error("Frame TTL must be positive and finite");
  }

  evictExpired(nowMs = this.options.now?.() ?? Date.now()): number {
    let evicted = 0;
    for (const [id, partial] of this.#pending) {
      if (partial.expiresAt <= nowMs) {
        this.#pending.delete(id);
        evicted++;
      }
    }
    for (const [id, expiresAt] of this.#completed) {
      if (expiresAt <= nowMs) {
        this.#completed.delete(id);
        evicted++;
      }
    }
    return evicted;
  }

  async push(input: unknown, nowMs = this.options.now?.() ?? Date.now()): Promise<WsFrame | undefined> {
    this.evictExpired(nowMs);
    const chunk = ChunkedFrameSchema.parse(input);
    if (chunk.sequence >= chunk.total) throw new Error("Chunk sequence exceeds frame range");
    const bytes = decodeBase64Url(chunk.data);
    if (bytes.length > CHUNK_MAX_BYTES) throw new Error("Chunk exceeds maximum size");
    if (chunk.sequence < chunk.total - 1 && bytes.length !== CHUNK_MAX_BYTES) {
      throw new Error("Non-final chunk has invalid size");
    }

    if (this.#completed.has(chunk.frameId)) throw new Error("Duplicate chunk");
    let partial = this.#pending.get(chunk.frameId);
    if (!partial) {
      if (chunk.sequence !== 0) throw new Error("Out-of-order chunk");
      if (chunk.total > 1 && this.#pending.size >= maxPendingFrames) throw new Error("Too many tracked frames");
      partial = {
        total: chunk.total, sha256: chunk.sha256, expiresAt: nowMs + (this.options.ttlMs ?? FRAME_TTL_MS),
        chunks: [], size: 0,
      };
      this.#pending.set(chunk.frameId, partial);
    }
    if (chunk.sequence < partial.chunks.length) throw new Error("Duplicate chunk");
    if (partial.total !== chunk.total || partial.sha256 !== chunk.sha256) throw new Error("Inconsistent chunk metadata");
    if (chunk.sequence !== partial.chunks.length) throw new Error("Out-of-order chunk");

    partial.chunks.push(bytes);
    partial.size += bytes.length;
    if (partial.chunks.length !== partial.total) return;

    this.#pending.delete(chunk.frameId);
    // Keep a bounded replay history without occupying in-flight transfer slots.
    if (this.#completed.size >= maxCompletedFrames) {
      const oldest = this.#completed.keys().next().value;
      if (oldest !== undefined) this.#completed.delete(oldest);
    }
    this.#completed.set(chunk.frameId, nowMs + (this.options.ttlMs ?? FRAME_TTL_MS));
    const frame = new Uint8Array(partial.size);
    let offset = 0;
    for (const part of partial.chunks) {
      frame.set(part, offset);
      offset += part.length;
    }
    if (await digest(frame) !== partial.sha256) throw new Error("Frame SHA-256 integrity check failed");
    return WsFrameSchema.parse(JSON.parse(decoder.decode(frame)));
  }
}
