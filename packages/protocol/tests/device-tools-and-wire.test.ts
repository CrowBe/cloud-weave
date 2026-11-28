import { describe, expect, test } from "vitest";
import {
  AUTH_CHALLENGE_TTL_MS, BootstrapCapabilitiesSchema, BootstrapPayloadSchema, ConsoleRunSchema,
  ConsoleSessionSchema, DEFAULT_LEASE_AUDIENCE, DEFAULT_LEASE_ISSUER, DEFAULT_ROUTING_POLICY,
  DEVICE_TOOL_DEFINITIONS, DeviceHardwareStateSchema, DeviceNodeRecordSchema, DeviceRegistrationInputSchema,
  DeviceRegistrationResponseSchema, FleetLeaseRequestSchema, LoopbackGrantSchema, NodeIdSchema,
  OAuthStartSchema, ProviderTestResultSchema, PublicCapabilityLeaseSchema, PublicKeyBase64UrlSchema,
  SessionAgentFrameSchema, SessionClientCommandSchema, SessionSummarySchema, TRANSPORT_ENVELOPE_MAX_BYTES,
  ToolChannelEventSchema, ToolDescriptorSchema, TurnInputSchema, TurnResultSchema, WS_HEARTBEAT_INTERVAL_MS,
  WS_KEEPALIVE_PING, WS_KEEPALIVE_PONG, WS_LIVENESS_TIMEOUT_MS, WsFrameSchema, createConsoleRun,
  createDefaultProviderConnections, deviceToolCatalog, exportPublicKeyBase64Url, generateEd25519KeyPair,
  isKnownDeviceTool, outputChannelForTool, scopeForDeviceTool,
} from "../src/index.js";
import { DEMO_NODES, createDemoNodeRecord, demoHardware } from "../src/demo.js";

describe("device tools registry", () => {
  test("pairs every catalog tool with a scope, risk level, and output channel and fails closed", () => {
    const catalog = deviceToolCatalog("arch-hypr-gpu01");
    expect(catalog).toHaveLength(DEVICE_TOOL_DEFINITIONS.length);
    for (const tool of catalog) {
      expect(ToolDescriptorSchema.parse(tool)).toEqual(tool);
      expect(isKnownDeviceTool(tool.name)).toBe(true);
      expect(scopeForDeviceTool(tool.name)).toBeDefined();
    }
    expect(scopeForDeviceTool("fs.read")).toBe("device:exec");
    expect(scopeForDeviceTool("browser.click")).toBe("device:exec");
    expect(scopeForDeviceTool("desktop.capture")).toBe("device:admin");
    expect(scopeForDeviceTool("mcp.call_tool")).toBe("device:admin");
    expect(scopeForDeviceTool("cli.gemini")).toBe("device:inference");
    expect(scopeForDeviceTool("cli.codex")).toBe("device:inference");

    // Fail-closed on unknown tools
    expect(scopeForDeviceTool("unknown.tool")).toBeUndefined();
    expect(scopeForDeviceTool("")).toBeUndefined();
    expect(scopeForDeviceTool("exec.custom")).toBeUndefined();
    expect(isKnownDeviceTool("unknown.tool")).toBe(false);

    // Output channel routing
    expect(outputChannelForTool("browser.navigate")).toBe("browser");
    expect(outputChannelForTool("browser.snapshot")).toBe("browser");
    expect(outputChannelForTool("browser.custom")).toBe("browser");
    expect(outputChannelForTool("exec.run")).toBe("terminal");
    expect(outputChannelForTool("fs.write")).toBe("terminal");
    expect(outputChannelForTool("unknown.tool")).toBe("terminal");
  });
});

describe("canonical wire schemas, defaults & transport constants", () => {
  test("validates node IDs, keys, frames with leaseId, and shared transport constants", async () => {
    const key = await exportPublicKeyBase64Url((await generateEd25519KeyPair()).publicKey);
    expect(NodeIdSchema.parse("arch-hypr-gpu01")).toBe("arch-hypr-gpu01");
    expect(NodeIdSchema.safeParse("-bad").success).toBe(false);
    expect(NodeIdSchema.safeParse("bad/id").success).toBe(false);
    expect(PublicKeyBase64UrlSchema.parse(key)).toBe(key);
    expect(PublicKeyBase64UrlSchema.safeParse("short").success).toBe(false);

    const invoke = WsFrameSchema.parse({
      type: "tool_invoke",
      streamId: "stream-1",
      leaseId: "lease-1",
      request: { invocationId: "inv-1", toolName: "fs.read", arguments: { path: "README.md" } },
    });
    expect(invoke.type === "tool_invoke" && invoke.leaseId).toBe("lease-1");

    const infer = WsFrameSchema.parse({
      type: "inference_request",
      streamId: "stream-2",
      leaseId: "lease-2",
      model: "qwen2.5:7b",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(infer.type === "inference_request" && infer.leaseId).toBe("lease-2");

    expect(TRANSPORT_ENVELOPE_MAX_BYTES).toBe(24_000);
    expect(WS_KEEPALIVE_PING).toBe("ping");
    expect(WS_KEEPALIVE_PONG).toBe("pong");
    expect(AUTH_CHALLENGE_TTL_MS).toBe(15_000);
    expect(WS_HEARTBEAT_INTERVAL_MS).toBe(15_000);
    expect(WS_LIVENESS_TIMEOUT_MS).toBe(45_000);
  });

  test("validates wire contracts and defaults", async () => {
    const key = await exportPublicKeyBase64Url((await generateEd25519KeyPair()).publicKey);

    expect(TurnInputSchema.parse({ prompt: "  hello  " })).toEqual({ prompt: "hello" });
    expect(ToolChannelEventSchema.parse({ type: "chunk", delta: "ok" })).toEqual({ type: "chunk", delta: "ok" });
    expect(ToolChannelEventSchema.parse({
      type: "result", result: { invocationId: "inv-1", status: "ok", output: { ok: true } },
    }).type).toBe("result");

    const run = ConsoleRunSchema.parse(createConsoleRun("run-1"));
    const session = ConsoleSessionSchema.parse({ id: "sess-1", messages: [], run });
    expect(SessionSummarySchema.parse({ id: "sess-1", title: "Demo", createdAtMs: 10 }).title).toBe("Demo");
    expect(TurnResultSchema.parse({ runId: "run-1", status: "done", events: [{ type: "done" }] }).status).toBe("done");

    const leaseReq = FleetLeaseRequestSchema.parse({
      request: {
        id: "req-1", deviceId: "node-1", requestedBy: "demo-owner",
        scopes: ["device:exec"], requestedAtMs: 100, durationMs: 5000,
      },
      status: "pending",
    });
    expect(leaseReq.status).toBe("pending");

    const defaults = createDefaultProviderConnections();
    expect(ProviderTestResultSchema.parse({
      ...defaults.workers_ai,
      status: "connected",
      lastValidatedAt: "2026-11-28T00:00:00Z",
    }).lastValidatedAt).toBe("2026-11-28T00:00:00Z");

    const regInput = DeviceRegistrationInputSchema.parse({
      id: "node-1", name: "  Studio  ", publicKey: key,
    });
    expect(regInput.name).toBe("Studio");

    const regRes = DeviceRegistrationResponseSchema.parse({
      workspacePublicKey: key, issuer: DEFAULT_LEASE_ISSUER, audience: DEFAULT_LEASE_AUDIENCE,
    });
    expect(regRes.workspacePublicKey).toBe(key);

    expect(OAuthStartSchema.parse({
      provider: "codex", state: "state-1", authorizationUrl: "https://example.com/auth",
    })).toMatchObject({ provider: "codex", mode: "redirect" });
    expect(OAuthStartSchema.parse({
      provider: "gemini", state: "state-2", authorizationUrl: "http://127.0.0.1:8787/auth", mode: "loopback",
    }).mode).toBe("loopback");

    expect(LoopbackGrantSchema.parse({
      code: "code-1", state: "state-1", redirectUri: "http://127.0.0.1:8787/cb",
    }).code).toBe("code-1");

    expect(BootstrapCapabilitiesSchema.parse({ local: true, testSeed: false })).toEqual({ local: true, testSeed: false });
    const bootstrap = BootstrapPayloadSchema.parse({
      serverTimeMs: 1000,
      iam: { activeUserId: "owner", activeRole: "owner", members: [], auditLog: [] },
      fleet: {
        nodes: [],
        requests: [leaseReq],
        leases: [{
          id: "lease-1", deviceId: "node-1", requestId: "req-1", scopes: ["device:exec"],
          issuedAtMs: 100, expiresAtMs: 5100, status: "active", token: "should-be-stripped",
        }],
      },
      providers: {
        entries: {
          codex: { connection: defaults.codex },
          gemini: { connection: defaults.gemini },
          workers_ai: { connection: defaults.workers_ai },
          local_node: { connection: defaults.local_node },
        },
        routingPolicy: DEFAULT_ROUTING_POLICY,
      },
      console: { activeSessionId: session.id, sessions: [session] },
      traces: { spans: [] },
    });
    expect(bootstrap.capabilities).toEqual({ local: false, testSeed: false });
    expect("token" in (bootstrap.fleet.leases[0] ?? {})).toBe(false);
    expect(PublicCapabilityLeaseSchema.parse(bootstrap.fleet.leases[0])).toEqual(bootstrap.fleet.leases[0]);

    expect(SessionAgentFrameSchema.parse({ type: "session_snapshot", session }).type).toBe("session_snapshot");
    expect(SessionAgentFrameSchema.parse({ type: "session_event", runId: "run-1", event: { type: "done" } }).type).toBe("session_event");
    expect(SessionClientCommandSchema.parse("sync")).toBe("sync");
  });
});

describe("demo fixtures subpath", () => {
  test("DEMO_NODES, demoHardware, and createDemoNodeRecord conform to protocol schemas", () => {
    expect(DEMO_NODES.map((node) => node.id)).toEqual(["arch-hypr-gpu01", "macbook-m4-max"]);
    for (const spec of DEMO_NODES) {
      expect(NodeIdSchema.parse(spec.id)).toBe(spec.id);
      const hardware = demoHardware(spec.id);
      expect(DeviceHardwareStateSchema.parse(hardware)).toEqual(hardware);
      const record = createDemoNodeRecord(spec);
      expect(DeviceNodeRecordSchema.parse(record)).toEqual(record);
    }
  });
});
