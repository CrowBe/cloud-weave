import {
  DEFAULT_ROUTING_POLICY, deviceToolCatalog, encodeBase64Url, encodeChunkedFrames, exportPublicKeyBase64Url,
  FrameReassembler, generateEd25519KeyPair, readNdjson, SessionAgentFrameSchema, signBytes, ToolChannelEventSchema,
} from "@cloud-weave/protocol";
import { demoHardware } from "@cloud-weave/protocol/demo";
import type { CapabilityLease, WsFrame } from "@cloud-weave/protocol";
import { expect, test, vi } from "vitest";
import type { ControlPlaneEnv } from "../src/server/void-bindings.js";
import { memoryStorage } from "./sqlite-fixture.js";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(readonly ctx: DurableObjectState, readonly env: ControlPlaneEnv) {}
  },
}));
vi.mock("agents", () => ({
  Agent: class<State> {
    readonly name = "session-one";
    initialState!: State;
    private saved: State | undefined;
    constructor(readonly ctx: DurableObjectState, readonly env: ControlPlaneEnv) {}
    get state() { return this.saved ?? this.initialState; }
    setState(state: State) { this.saved = state; }
    broadcast = vi.fn();
    sql<T extends Record<string, SqlStorageValue>>(strings: TemplateStringsArray, ...values: SqlStorageValue[]) {
      return this.ctx.storage.sql.exec<T>(strings.join("?"), ...values).toArray();
    }
  },
}));

function namespace<T>(object: T) { return { getByName: () => object }; }
const nodeId = "arch-hypr-gpu01";

async function setupDeviceFixture(authorizeLeaseImpl?: (jwt: string, deviceId: string, scope?: string) => Promise<CapabilityLease>) {
  const { DeviceNodeDO } = await import("../src/server/durable-objects/device-node-do.js");
  const db = memoryStorage();
  const pair = await generateEd25519KeyPair();
  const publicKey = await exportPublicKeyBase64Url(pair.publicKey);
  const lease: CapabilityLease = {
    id: "lease-123",
    requestId: "req-1",
    deviceId: nodeId,
    scopes: ["device:exec", "device:inference"],
    issuedAtMs: Date.now() - 1_000,
    expiresAtMs: Date.now() + 60_000,
    status: "active",
  };
  const authorizeLease = vi.fn(authorizeLeaseImpl ?? (async () => lease));
  const env = {
    WORKSPACE_DO: namespace({ getDevice: async () => ({ publicKey }), authorizeLease }),
  } as unknown as ControlPlaneEnv;
  const outbound: string[] = [];
  function mockSocket() {
    let attachment: unknown = { phase: "new", deviceId: nodeId };
    return {
      deserializeAttachment: () => attachment,
      serializeAttachment: (value: unknown) => { attachment = value; },
      close: vi.fn(),
      send: (chunk: string) => { outbound.push(chunk); },
      readyState: 1,
    };
  }
  const good = mockSocket();
  const bad = mockSocket();
  const sockets = [good, bad];
  const ctx = { storage: db.storage, getWebSockets: () => sockets, setWebSocketAutoResponse: vi.fn() } as unknown as DurableObjectState;
  vi.stubGlobal("WebSocketRequestResponsePair", class {});

  const device = new DeviceNodeDO(ctx, env);
  const consume = async (socket: ReturnType<typeof mockSocket>, frame: WsFrame, target = device) => {
    for (const chunk of await encodeChunkedFrames(frame)) {
      await target.webSocketMessage(socket as unknown as WebSocket, JSON.stringify(chunk));
    }
  };
  const drainFrames = async (): Promise<WsFrame[]> => {
    const assembler = new FrameReassembler();
    const frames: WsFrame[] = [];
    while (outbound.length) {
      const text = outbound.shift();
      if (!text) break;
      const frame = await assembler.push(JSON.parse(text));
      if (frame) frames.push(frame);
    }
    return frames;
  };
  const authenticate = async (socket = good) => {
    await consume(socket, { type: "hello", deviceId: nodeId, version: "0.1.0" });
    const challenge = (await drainFrames()).at(-1);
    if (challenge?.type !== "auth_challenge") throw new Error("Expected auth_challenge");
    const signature = await signBytes(pair.privateKey, new TextEncoder().encode(challenge.nonce));
    await consume(socket, { type: "auth_response", deviceId: nodeId, signature: encodeBase64Url(signature) });
    return { authOk: (await drainFrames()).at(-1), signature };
  };
  return { DeviceNodeDO, db, ctx, env, device, good, bad, lease, authorizeLease, consume, drainFrames, authenticate };
}

test("authenticates a device, stores live telemetry across wakes, and rejects bad signatures", async () => {
  const f = await setupDeviceFixture();
  try {
    const { authOk, signature } = await f.authenticate(f.good);
    expect(authOk).toMatchObject({ type: "auth_ok", deviceId: nodeId });
    await f.consume(f.good, { type: "telemetry", deviceId: nodeId, hardware: demoHardware(nodeId) });
    const revived = new f.DeviceNodeDO(f.ctx, f.env);
    expect(revived.getSnapshot()).toMatchObject({ status: "online", hardware: { os: "Arch Linux / Wayland / Hyprland" } });

    await f.consume(f.bad, { type: "hello", deviceId: nodeId, version: "0.1.0" }, revived);
    await f.drainFrames();
    await f.consume(f.bad, { type: "auth_response", deviceId: nodeId, signature: encodeBase64Url(signature) }, revived);
    expect(f.bad.close).toHaveBeenCalledWith(1008, "Invalid device frame");
  } finally {
    vi.unstubAllGlobals();
    f.db.close();
  }
});

test("streams tool/inference with explicit leaseId, revokes leases, propagates disconnects, and enforces stream limits", async () => {
  const f = await setupDeviceFixture();
  try {
    await f.authenticate(f.good);

    // Fail-closed on unknown device tool name.
    await expect(f.device.streamTool("jwt-token", {
      invocationId: "bad-tool",
      toolName: "unknown.tool",
      arguments: {},
    })).rejects.toMatchObject({ status: 400 });

    // streamTool delivers lease_push + tool_invoke with explicit leaseId and yields chunk + result events.
    const toolStream = await f.device.streamTool("jwt-token", {
      invocationId: "inv-1",
      toolName: "fs.read",
      arguments: { path: "demo.txt" },
    });
    const toolOutbound = await f.drainFrames();
    expect(toolOutbound[0]).toMatchObject({ type: "lease_push", token: "jwt-token" });
    const invokeFrame = toolOutbound[1];
    if (invokeFrame?.type !== "tool_invoke") throw new Error("Expected tool_invoke");
    expect(invokeFrame.leaseId).toBe(f.lease.id);
    expect(invokeFrame.streamId).not.toContain(f.lease.id);

    await f.consume(f.good, { type: "tool_chunk", streamId: invokeFrame.streamId, sequence: 0, delta: "hello ", done: false });
    await f.consume(f.good, {
      type: "tool_result",
      streamId: invokeFrame.streamId,
      result: { invocationId: "inv-1", status: "ok", output: { content: "hello" } },
    });
    const toolEvents = [];
    for await (const event of readNdjson(toolStream, ToolChannelEventSchema)) toolEvents.push(event);
    expect(toolEvents).toEqual([
      { type: "chunk", delta: "hello " },
      { type: "result", result: { invocationId: "inv-1", status: "ok", output: { content: "hello" } } },
    ]);

    // streamInference sends inference_request with explicit leaseId and streams chunks until done.
    const inferenceStream = await f.device.streamInference({
      leaseJwt: "jwt-token",
      model: "qwen2.5:7b",
      encoding: "ndjson",
      messages: [{ role: "user", content: "hi" }],
    });
    const infOutbound = await f.drainFrames();
    const infFrame = infOutbound.find((frame) => frame.type === "inference_request");
    if (infFrame?.type !== "inference_request") throw new Error("Expected inference_request");
    expect(infFrame.leaseId).toBe(f.lease.id);
    await f.consume(f.good, { type: "inference_chunk", streamId: infFrame.streamId, sequence: 0, delta: '{"type":"text","delta":"ok"}\n', done: false });
    await f.consume(f.good, { type: "inference_chunk", streamId: infFrame.streamId, sequence: 1, delta: '{"type":"done"}\n', done: true });
    expect(await new Response(inferenceStream).text()).toBe('{"type":"text","delta":"ok"}\n{"type":"done"}\n');

    // revokeLeases sends lease_revoke frames.
    await f.device.revokeLeases([f.lease.id]);
    expect(await f.drainFrames()).toEqual([{ type: "lease_revoke", leaseId: f.lease.id }]);

    // Stream limit enforcement: out-of-order sequence closes socket with 1008.
    const limitedStream = await f.device.streamInference({
      leaseJwt: "jwt-token",
      model: "qwen2.5:7b",
      encoding: "ndjson",
      messages: [{ role: "user", content: "limit" }],
    });
    const limitedFrame = (await f.drainFrames()).find((frame) => frame.type === "inference_request");
    if (limitedFrame?.type !== "inference_request") throw new Error("Expected inference_request");
    await f.consume(f.good, { type: "inference_chunk", streamId: limitedFrame.streamId, sequence: 5, delta: "bad-seq", done: false });
    expect(f.good.close).toHaveBeenCalledWith(1008, "Invalid device frame");
    await limitedStream.cancel();

    // Disconnect error propagation fails active tool and inference streams cleanly.
    const disconnectedTool = await f.device.streamTool("jwt-token", {
      invocationId: "inv-disconnect",
      toolName: "fs.read",
      arguments: { path: "demo.txt" },
    });
    const disconnectedInf = await f.device.streamInference({
      leaseJwt: "jwt-token",
      model: "qwen2.5:7b",
      encoding: "ndjson",
      messages: [{ role: "user", content: "drop" }],
    });
    await f.drainFrames();
    f.device.webSocketClose(f.good as unknown as WebSocket, 1006, "");
    const disconnectEvents = [];
    for await (const event of readNdjson(disconnectedTool, ToolChannelEventSchema)) disconnectEvents.push(event);
    expect(disconnectEvents).toEqual([
      { type: "result", result: { invocationId: "inv-disconnect", status: "error", error: "Node connection closed" } },
    ]);
    await expect(new Response(disconnectedInf).text()).rejects.toThrow("Node connection closed");
  } finally {
    vi.unstubAllGlobals();
    f.db.close();
  }
});

test("persists a paused Agent turn, applies SessionDO migrations, and resumes with the approved tool result", async () => {
  const { SessionDO } = await import("../src/server/durable-objects/session-do.js");
  const db = memoryStorage();
  const ctx = { storage: db.storage } as unknown as DurableObjectState;
  const lease: CapabilityLease = {
    id: "lease-id",
    requestId: "approval",
    deviceId: nodeId,
    scopes: ["device:exec"],
    issuedAtMs: 0,
    expiresAtMs: 60_000,
    status: "active",
    token: "an-approved-test-token",
  };
  let approved = false;
  const invoke = vi.fn((_token: string, request: { invocationId: string }) => new Response([
    JSON.stringify({ type: "chunk", delta: "first result" }),
    JSON.stringify({ type: "result", result: { invocationId: request.invocationId, status: "ok", output: { bytesWritten: 20 } } }),
  ].join("\n")).body);
  const ingestSpan = vi.fn(async () => undefined);
  const bindings = {
    APP_ORIGIN: "http://127.0.0.1:8787",
    CLOUD_WEAVE_MOCK_INFERENCE: "1",
    WORKSPACE_DO: namespace({
      getRoutingPolicy: () => DEFAULT_ROUTING_POLICY,
      listDevices: () => [{ id: nodeId, name: nodeId, grants: ["device:exec"], status: "online", hardware: demoHardware(nodeId) }],
      listProviders: () => [],
      searchTools: () => deviceToolCatalog(nodeId).map((tool) => ({ tool, score: 1 })),
      queryTraces: () => [],
      ingestSpan,
      requestLease: () => ({ id: "approval" }),
      getRequest: () => ({ status: approved ? "approved" : "pending" }),
      findActiveLease: () => approved ? lease : null,
    }),
    DEVICE_NODE_DO: namespace({ streamTool: invoke }),
  } as unknown as ControlPlaneEnv;
  try {
    const session = new SessionDO(ctx, bindings);
    expect(db.storage.sql.exec("SELECT version FROM _cw_migrations").toArray()).toEqual([{ version: 1 }]);
    const first = await session.runTurn("session-one", "actor-a", { prompt: "Write a file." });
    expect(first.status).toBe("paused");
    expect(first.events.filter(({ type }) => type === "lint_repair")).toHaveLength(3);
    for (const [payload] of (session.broadcast as ReturnType<typeof vi.fn>).mock.calls) {
      expect(() => SessionAgentFrameSchema.parse(JSON.parse(String(payload)))).not.toThrow();
    }
    await expect(session.resume("actor-b")).rejects.toMatchObject({ status: 404 });
    expect((await session.resume("actor-a")).status).toBe("paused");
    expect(invoke).not.toHaveBeenCalled();
    approved = true;
    const resumed = await session.resume("actor-a", "approval");
    expect(resumed.status).toBe("done");
    expect(resumed.events.slice(-5).map(({ type }) => type))
      .toEqual(["guardrail_approval_resolved", "tool_invoke", "terminal_output_chunk", "tool_result", "done"]);
    expect(session.snapshot("session-one").messages.map(({ role }) => role)).toEqual(["user", "tool", "assistant"]);
    expect(ingestSpan).toHaveBeenCalledWith(expect.objectContaining({ name: "device.invoke", nodeId }));
  } finally {
    db.close();
  }
});
