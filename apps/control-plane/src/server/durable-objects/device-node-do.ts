import { DurableObject } from "cloudflare:workers";
import {
  AUTH_CHALLENGE_TTL_MS, DeviceHardwareStateSchema, encodeBase64Url, encodeChunkedFrames, FrameReassembler,
  importPublicKeyBase64Url, readNdjson, scopeForDeviceTool, ToolChannelEventSchema, ToolInvokeResultSchema,
  TRANSPORT_ENVELOPE_MAX_BYTES, verifyChallengeNonce, WS_KEEPALIVE_PING, WS_KEEPALIVE_PONG, WS_LIVENESS_TIMEOUT_MS,
} from "@cloud-weave/protocol";
import type {
  CapabilityLease, DeviceNodeRecord, ToolChannelEvent, ToolInvokeRequest, ToolInvokeResult, WsFrame,
} from "@cloud-weave/protocol";
import { z } from "zod";
import { ApiError } from "../storage.js";
import { verifyAccessServiceToken, workspace } from "../void-bindings.js";
import type { ControlPlaneEnv } from "../void-bindings.js";
import { applyMigrations } from "./migrations.js";

const migrations = [{
  version: 1,
  sql: `
    CREATE TABLE snapshot (id INTEGER PRIMARY KEY CHECK(id = 1), heartbeat INTEGER, updated INTEGER NOT NULL, hardware TEXT);
    CREATE TABLE active_leases (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, token TEXT NOT NULL);
    CREATE TABLE pending_streams (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL,
      expires_at INTEGER NOT NULL, invocation_id TEXT, next_sequence INTEGER NOT NULL DEFAULT 0,
      result TEXT, error TEXT, done INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE stream_chunks (id TEXT NOT NULL, sequence INTEGER NOT NULL, delta TEXT NOT NULL,
      PRIMARY KEY (id, sequence));
  `,
}, {
  version: 2,
  sql: "ALTER TABLE pending_streams ADD COLUMN total_bytes INTEGER NOT NULL DEFAULT 0",
}];

const attachmentSchema = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("new"), deviceId: z.string() }),
  z.object({ phase: z.literal("challenged"), deviceId: z.string(), nonce: z.string(), expiresAtMs: z.number() }),
  z.object({ phase: z.literal("ready"), deviceId: z.string(), sessionId: z.string() }),
]);
type Attachment = z.infer<typeof attachmentSchema>;
type InferenceRequest = Omit<Extract<WsFrame, { type: "inference_request" }>, "type" | "streamId" | "leaseId"> & {
  leaseJwt: string;
  timeoutMs?: number;
};
type StreamRow = {
  id: string;
  kind: string;
  session_id: string;
  expires_at: number;
  next_sequence: number;
  invocation_id: string | null;
  result: string | null;
  error: string | null;
  done: number;
  total_bytes: number;
};

export class DeviceNodeDO extends DurableObject<ControlPlaneEnv> {
  private readonly sql: SqlStorage;
  private readonly reassemblers = new WeakMap<WebSocket, FrameReassembler>();
  private readonly inbound = new WeakMap<WebSocket, Promise<void>>();
  private readonly waiters = new Map<string, () => void>();

  constructor(ctx: DurableObjectState, env: ControlPlaneEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    applyMigrations(this.sql, migrations, (apply) => ctx.storage.transactionSync(apply));
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(WS_KEEPALIVE_PING, WS_KEEPALIVE_PONG));
  }

  override async fetch(request: Request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("WebSocket required", { status: 426 });
    if (!verifyAccessServiceToken(request.headers, this.env)) return new Response("Forbidden", { status: 403 });
    const id = decodeURIComponent(new URL(request.url).pathname.split("/").at(-1) ?? "");
    if (!(await workspace(this.env).getDevice(id))?.publicKey) return new Response("Device not found", { status: 404 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ phase: "new", deviceId: id } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  private attachment(socket: WebSocket) {
    return attachmentSchema.parse(socket.deserializeAttachment());
  }

  private async send(socket: WebSocket, frame: WsFrame) {
    for (const chunk of await encodeChunkedFrames(frame)) socket.send(JSON.stringify(chunk));
  }

  private readySocket() {
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const session = this.attachment(socket);
      if (session.phase === "ready") return { socket, session };
    }
  }

  override async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer) {
    const previous = this.inbound.get(socket) ?? Promise.resolve();
    const task = previous.then(async () => {
      if (typeof data !== "string" || data.length > TRANSPORT_ENVELOPE_MAX_BYTES) {
        throw new Error("Invalid transport envelope");
      }
      let assembler = this.reassemblers.get(socket);
      if (!assembler) {
        assembler = new FrameReassembler();
        this.reassemblers.set(socket, assembler);
      }
      const frame = await assembler.push(JSON.parse(data));
      if (frame) await this.receive(socket, frame);
    }).catch(() => socket.close(1008, "Invalid device frame"));
    this.inbound.set(socket, task);
    await task;
  }

  private async receive(socket: WebSocket, frame: WsFrame) {
    const session = this.attachment(socket);
    if (session.phase !== "ready") {
      if (frame.type === "hello" && session.phase === "new" && frame.deviceId === session.deviceId) {
        const nonce = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
        const expiresAtMs = Date.now() + AUTH_CHALLENGE_TTL_MS;
        socket.serializeAttachment({ phase: "challenged", deviceId: session.deviceId, nonce, expiresAtMs } satisfies Attachment);
        await this.send(socket, { type: "auth_challenge", nonce, expiresAtMs });
        return;
      }
      if (
        frame.type !== "auth_response" ||
        session.phase !== "challenged" ||
        frame.deviceId !== session.deviceId ||
        Date.now() >= session.expiresAtMs
      ) throw new Error("Invalid challenge response");
      const node = await workspace(this.env).getDevice(session.deviceId);
      if (!node?.publicKey) throw new Error("Invalid device signature");
      const key = await importPublicKeyBase64Url(node.publicKey);
      if (!await verifyChallengeNonce(key, session.nonce, frame.signature)) throw new Error("Invalid device signature");
      const ready: Attachment = { phase: "ready", deviceId: session.deviceId, sessionId: crypto.randomUUID() };
      const old = this.readySocket();
      socket.serializeAttachment(ready);
      if (old && old.socket !== socket) old.socket.close(1000, "Superseded by a new device connection");
      this.updateSnapshot();
      await this.send(socket, { type: "auth_ok", deviceId: ready.deviceId, sessionId: ready.sessionId });
      return;
    }
    switch (frame.type) {
      case "heartbeat":
      case "telemetry":
        if (frame.deviceId !== session.deviceId) throw new Error("Device mismatch");
        this.updateSnapshot(frame.type === "telemetry" ? JSON.stringify(frame.hardware) : null);
        break;
      case "tool_chunk":
      case "tool_result":
      case "inference_chunk":
      case "error":
        if (frame.streamId) this.receiveStream(session.sessionId, frame, frame.streamId);
        break;
      default:
        throw new Error("Unexpected device frame");
    }
  }

  private updateSnapshot(hardware: string | null = null) {
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO snapshot VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
        heartbeat = excluded.heartbeat, updated = excluded.updated, hardware = coalesce(excluded.hardware, snapshot.hardware)`,
      now,
      now,
      hardware,
    );
  }

  getSnapshot(): Pick<DeviceNodeRecord, "status" | "lastHeartbeatAtMs" | "statusUpdatedAtMs" | "hardware"> {
    const [row] = this.sql.exec<{ heartbeat: number | null; updated: number; hardware: string | null }>(
      "SELECT heartbeat, updated, hardware FROM snapshot WHERE id = 1",
    ).toArray();
    return {
      status: this.readySocket() && row?.heartbeat && Date.now() - row.heartbeat < WS_LIVENESS_TIMEOUT_MS ? "online" : "offline",
      statusUpdatedAtMs: row?.updated,
      lastHeartbeatAtMs: row?.heartbeat ?? null,
      hardware: row?.hardware ? DeviceHardwareStateSchema.parse(JSON.parse(row.hardware)) : null,
    };
  }

  override webSocketClose(socket: WebSocket, code: number, reason: string) {
    const session = this.attachment(socket);
    if (session.phase === "ready") {
      const ids = this.sql.exec<{ id: string }>(
        "SELECT id FROM pending_streams WHERE session_id = ? AND done = 0",
        session.sessionId,
      ).toArray();
      this.sql.exec(
        "UPDATE pending_streams SET done = 1, error = 'Node connection closed' WHERE session_id = ? AND done = 0",
        session.sessionId,
      );
      if (!this.readySocket()) this.sql.exec("UPDATE snapshot SET updated = ? WHERE id = 1", Date.now());
      for (const { id } of ids) this.waiters.get(id)?.();
    }
    if ([1005, 1006, 1015].includes(code)) socket.close(1011, "Device disconnected");
    else socket.close(code, reason);
  }

  override webSocketError(socket: WebSocket) {
    this.webSocketClose(socket, 1011, "Device transport error");
  }

  private async authorize(jwt: string, scope?: Parameters<ReturnType<typeof workspace>["authorizeLease"]>[2]) {
    const connection = this.readySocket();
    if (!connection || this.getSnapshot().status !== "online") throw new ApiError(503, "Node is offline");
    try {
      const lease = await workspace(this.env).authorizeLease(jwt, connection.session.deviceId, scope);
      return { ...connection, lease };
    } catch {
      throw new ApiError(403, "A valid device lease is required");
    }
  }

  private async deliverLease(socket: WebSocket, lease: CapabilityLease, token: string) {
    this.sql.exec("DELETE FROM active_leases WHERE expires_at <= ?", Date.now());
    this.sql.exec("INSERT OR REPLACE INTO active_leases VALUES (?, ?, ?)", lease.id, lease.expiresAtMs, token);
    await this.send(socket, { type: "lease_push", lease, token });
  }

  async pushLease(leaseJwt: string) {
    const { socket, lease } = await this.authorize(leaseJwt);
    await this.deliverLease(socket, lease, leaseJwt);
  }

  async revokeLeases(leaseIds: string[] | "all") {
    const ids = leaseIds === "all"
      ? this.sql.exec<{ id: string }>("SELECT id FROM active_leases").toArray().map(({ id }) => id)
      : leaseIds;
    const ready = this.readySocket();
    for (const id of ids) {
      this.sql.exec("DELETE FROM active_leases WHERE id = ?", id);
      if (ready) await this.send(ready.socket, { type: "lease_revoke", leaseId: id });
    }
  }

  private stream(id: string) {
    return this.sql.exec<StreamRow>("SELECT * FROM pending_streams WHERE id = ?", id).toArray()[0];
  }

  private startStream(sessionId: string, kind: string, timeout: number, invocationId?: string) {
    this.sql.exec("DELETE FROM stream_chunks WHERE id IN (SELECT id FROM pending_streams WHERE expires_at < ?)", Date.now());
    this.sql.exec("DELETE FROM pending_streams WHERE expires_at < ?", Date.now());
    const id = crypto.randomUUID();
    this.sql.exec(
      "INSERT INTO pending_streams (id, session_id, kind, expires_at, invocation_id) VALUES (?, ?, ?, ?, ?)",
      id,
      sessionId,
      kind,
      Date.now() + Math.min(Math.max(1, timeout), 120_000),
      invocationId ?? null,
    );
    return id;
  }

  private finish(id: string) {
    this.sql.exec("DELETE FROM stream_chunks WHERE id = ?", id);
    this.sql.exec("DELETE FROM pending_streams WHERE id = ?", id);
  }

  private receiveStream(
    sessionId: string,
    frame: Extract<WsFrame, { type: "inference_chunk" | "tool_chunk" | "tool_result" | "error" }>,
    id: string,
  ) {
    const row = this.stream(id);
    if (!row || row.done || row.session_id !== sessionId || row.expires_at <= Date.now()) return;
    if (frame.type === "error") {
      this.sql.exec("UPDATE pending_streams SET error = ?, done = 1 WHERE id = ?", frame.message, id);
    } else if (frame.type === "tool_result") {
      if (row.kind !== "tool" || row.invocation_id !== frame.result.invocationId) throw new Error("Unexpected tool result");
      this.sql.exec("UPDATE pending_streams SET result = ?, done = 1 WHERE id = ?", JSON.stringify(frame.result), id);
    } else {
      if (row.kind !== (frame.type === "tool_chunk" ? "tool" : "inference") || frame.sequence !== row.next_sequence) {
        throw new Error("Unexpected stream sequence");
      }
      const size = new TextEncoder().encode(frame.delta).byteLength;
      if (frame.sequence >= 8192 || size > 120_000 || row.total_bytes + size > 2_000_000) {
        throw new Error("Stream limit exceeded");
      }
      this.sql.exec("INSERT INTO stream_chunks VALUES (?, ?, ?)", id, frame.sequence, frame.delta);
      this.sql.exec(
        "UPDATE pending_streams SET next_sequence = next_sequence + 1, done = ?, total_bytes = total_bytes + ? WHERE id = ?",
        frame.type === "inference_chunk" && frame.done ? 1 : 0,
        size,
        id,
      );
    }
    this.waiters.get(id)?.();
  }

  private wait(id: string, deadline: number) {
    return new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.waiters.delete(id);
        resolve();
      };
      const timer = setTimeout(wake, Math.max(0, deadline - Date.now()));
      this.waiters.set(id, wake);
    });
  }

  async invokeTool(leaseJwt: string, toolName: string, args: ToolInvokeRequest["arguments"], timeoutMs = 30_000) {
    return (await this.invokeToolDetailed(leaseJwt, { invocationId: crypto.randomUUID(), toolName, arguments: args }, timeoutMs)).result;
  }

  async invokeToolDetailed(leaseJwt: string, request: ToolInvokeRequest, timeoutMs = 30_000): Promise<{
    result: ToolInvokeResult;
    chunks: string[];
  }> {
    const stream = await this.streamTool(leaseJwt, request, timeoutMs);
    const chunks: string[] = [];
    for await (const event of readNdjson(stream, ToolChannelEventSchema)) {
      if (event.type === "result") return { result: event.result, chunks };
      chunks.push(event.delta);
    }
    throw new ApiError(502, "Device did not provide a tool result");
  }

  async streamTool(leaseJwt: string, request: ToolInvokeRequest, timeoutMs = 30_000): Promise<ReadableStream<Uint8Array>> {
    const scope = scopeForDeviceTool(request.toolName);
    if (!scope) throw new ApiError(400, "Unknown device tool");
    const { socket, session, lease } = await this.authorize(leaseJwt, scope);
    const id = this.startStream(session.sessionId, "tool", timeoutMs, request.invocationId);
    try {
      await this.deliverLease(socket, lease, leaseJwt);
      await this.send(socket, { type: "tool_invoke", streamId: id, leaseId: lease.id, request });
      return this.readStream(id, request.invocationId);
    } catch (error) {
      this.finish(id);
      throw error;
    }
  }

  async streamInference(request: InferenceRequest): Promise<ReadableStream<Uint8Array>> {
    const { leaseJwt, timeoutMs, ...payload } = request;
    const { socket, session, lease } = await this.authorize(leaseJwt, "device:inference");
    const id = this.startStream(session.sessionId, "inference", timeoutMs ?? 60_000);
    try {
      await this.deliverLease(socket, lease, leaseJwt);
      await this.send(socket, { type: "inference_request", streamId: id, leaseId: lease.id, ...payload });
      return this.readStream(id);
    } catch (error) {
      this.finish(id);
      throw error;
    }
  }

  private readStream(id: string, invocationId?: string): ReadableStream<Uint8Array> {
    let sequence = 0;
    const encoder = new TextEncoder();
    const record = (event: ToolChannelEvent) => encoder.encode(JSON.stringify(event) + "\n");
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        for (;;) {
          const row = this.stream(id);
          if (!row || Date.now() >= row.expires_at) {
            this.finish(id);
            controller.error(new Error("Device stream timed out"));
            return;
          }
          const [chunk] = this.sql.exec<{ delta: string }>(
            "SELECT delta FROM stream_chunks WHERE id = ? AND sequence = ?",
            id,
            sequence,
          ).toArray();
          if (chunk) {
            this.sql.exec("DELETE FROM stream_chunks WHERE id = ? AND sequence = ?", id, sequence++);
            if (chunk.delta) {
              controller.enqueue(invocationId ? record({ type: "chunk", delta: chunk.delta }) : encoder.encode(chunk.delta));
              return;
            }
            continue;
          }
          if (row.done) {
            this.finish(id);
            if (invocationId) {
              const result: ToolInvokeResult = row.result
                ? ToolInvokeResultSchema.parse(JSON.parse(row.result))
                : { invocationId, status: "error", error: row.error ?? "Device did not return a result" };
              controller.enqueue(record({ type: "result", result }));
            } else if (row.error) {
              controller.error(new Error(row.error));
              return;
            }
            controller.close();
            return;
          }
          await this.wait(id, row.expires_at);
        }
      },
      cancel: () => {
        this.finish(id);
        this.waiters.get(id)?.();
      },
    }, { highWaterMark: 0 });
  }
}
