import {
  createDefaultProviderConnections, DEFAULT_ROUTING_POLICY, selectActiveLeases, selectFilteredSpans,
  selectTraceKpis, selectTraceRepairs,
} from "@cloud-weave/protocol";
import type {
  BootstrapPayload, CapabilityLease, CapabilityLeaseRequest, ConsoleSession, DeviceNodeRecord,
  FleetLeaseRequest, IamAuditLog, LintRepairEntry, LoopbackGrant, OAuthStart, ProviderConnection,
  ProviderTestResult, RoutingPolicy, SessionClientCommand, SessionSummary, TraceSpan, TurnResult,
} from "@cloud-weave/protocol";
import { describe, expect, it, vi } from "vitest";
import { createControlPlaneController } from "../src/web/state/controller.js";
import type { ControllerDeps } from "../src/web/state/controller.js";
import { ApiRequestError } from "../src/web/transport.js";
import type {
  ControlPlaneTransport, SessionStreamFrame, SessionStreamHandle, SessionStreamHandlers, SocketStatus,
} from "../src/web/transport.js";

const BASE_TIME = 1_700_000_000_000;
const PUBKEY = "A".repeat(43);

type WireConsoleSession = BootstrapPayload["console"]["sessions"][number];

function makeNode(overrides: Partial<DeviceNodeRecord> = {}): DeviceNodeRecord {
  return {
    id: "arch-hypr-gpu01",
    name: "Arch Hyprland RTX 4090",
    status: "online",
    lastHeartbeatAtMs: BASE_TIME,
    hardware: null,
    grants: ["device:inference", "device:exec", "device:admin"],
    publicKey: PUBKEY,
    ...overrides,
  };
}

function makeSession(overrides: Partial<WireConsoleSession> = {}): WireConsoleSession {
  return {
    id: "8c80d41e-c745-4d7a-8cb1-0c76f2cc230a",
    messages: [],
    run: null,
    ...overrides,
  };
}

function makeBootstrap(overrides: Partial<BootstrapPayload> = {}): BootstrapPayload {
  const defaults = createDefaultProviderConnections();
  const session = makeSession();
  return {
    serverTimeMs: BASE_TIME + 5_000,
    capabilities: { local: true, testSeed: true },
    iam: {
      activeUserId: "demo-owner",
      activeRole: "owner",
      members: [{ userId: "demo-owner", role: "owner" }],
      auditLog: [],
    },
    fleet: {
      nodes: [makeNode()],
      requests: [],
      leases: [],
    },
    providers: {
      entries: {
        codex: { connection: defaults.codex },
        gemini: { connection: defaults.gemini },
        workers_ai: { connection: { ...defaults.workers_ai, status: "connected" } },
        local_node: { connection: { ...defaults.local_node, status: "connected" } },
      },
      routingPolicy: DEFAULT_ROUTING_POLICY,
    },
    console: {
      activeSessionId: session.id,
      sessions: [session],
    },
    traces: {
      spans: [],
    },
    ...overrides,
  };
}

interface FakeStream extends SessionStreamHandle {
  sessionId: string;
  sent: SessionClientCommand[];
  closed: boolean;
  setOpen(open: boolean): void;
  emitStatus(status: SocketStatus): void;
  emitFrame(frame: SessionStreamFrame): void;
}

class FakeClock {
  nowMs: number;
  private nextId = 1;
  private readonly timers = new Map<number, { runAt: number; callback: () => void }>();

  constructor(initialMs = BASE_TIME) {
    this.nowMs = initialMs;
  }

  deps(): Pick<ControllerDeps, "now" | "setTimeout" | "clearTimeout"> {
    return {
      now: () => this.nowMs,
      setTimeout: (callback, delayMs) => {
        const id = this.nextId++;
        this.timers.set(id, { runAt: this.nowMs + Math.max(0, delayMs), callback });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (handle) => {
        this.timers.delete(handle as unknown as number);
      },
    };
  }

  pendingCount(): number {
    return this.timers.size;
  }

  advance(ms: number) {
    const target = this.nowMs + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.runAt <= target && entry.runAt < earliestAt) {
          earliestAt = entry.runAt;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = this.timers.get(earliestId);
      this.timers.delete(earliestId);
      this.nowMs = earliestAt;
      entry?.callback();
    }
    this.nowMs = target;
  }
}

interface FakeTransportHarness {
  transport: ControlPlaneTransport;
  streams: FakeStream[];
  bootstrapMock: ReturnType<typeof vi.fn<() => Promise<BootstrapPayload>>>;
  listNodesMock: ReturnType<typeof vi.fn<() => Promise<DeviceNodeRecord[]>>>;
  listRequestsMock: ReturnType<typeof vi.fn<() => Promise<FleetLeaseRequest[]>>>;
  listLeasesMock: ReturnType<typeof vi.fn<() => Promise<CapabilityLease[]>>>;
  setGrantsMock: ReturnType<typeof vi.fn<(deviceId: string, scopes: readonly ("device:inference" | "device:exec" | "device:admin")[]) => Promise<DeviceNodeRecord | null>>>;
  approveLeaseMock: ReturnType<typeof vi.fn<(requestId: string) => Promise<CapabilityLease>>>;
  denyLeaseMock: ReturnType<typeof vi.fn<(requestId: string) => Promise<FleetLeaseRequest>>>;
  oauthStartMock: ReturnType<typeof vi.fn<(provider: "codex" | "gemini") => Promise<OAuthStart>>>;
  oauthLoopbackMock: ReturnType<typeof vi.fn<(url: string) => Promise<LoopbackGrant>>>;
  oauthCallbackMock: ReturnType<typeof vi.fn<(provider: "codex" | "gemini", params: { code: string; state: string }) => Promise<ProviderConnection>>>;
  oauthDisconnectMock: ReturnType<typeof vi.fn<(provider: "codex" | "gemini") => Promise<void>>>;
  listProvidersMock: ReturnType<typeof vi.fn<() => Promise<ProviderConnection[]>>>;
  testProviderMock: ReturnType<typeof vi.fn<(provider: "codex" | "gemini" | "workers_ai" | "local_node") => Promise<ProviderTestResult>>>;
  savePolicyMock: ReturnType<typeof vi.fn<(policy: RoutingPolicy) => Promise<RoutingPolicy>>>;
  listSessionsMock: ReturnType<typeof vi.fn<() => Promise<SessionSummary[]>>>;
  createSessionMock: ReturnType<typeof vi.fn<(title: string) => Promise<SessionSummary>>>;
  getSessionMock: ReturnType<typeof vi.fn<(sessionId: string) => Promise<ConsoleSession>>>;
  runTurnMock: ReturnType<typeof vi.fn<(sessionId: string, input: { prompt: string }) => Promise<TurnResult>>>;
  querySpansMock: ReturnType<typeof vi.fn<() => Promise<TraceSpan[]>>>;
  queryRepairsMock: ReturnType<typeof vi.fn<() => Promise<LintRepairEntry[]>>>;
  queryAuditMock: ReturnType<typeof vi.fn<() => Promise<IamAuditLog[]>>>;
}

function createFakeTransport(initialBootstrap: BootstrapPayload = makeBootstrap()): FakeTransportHarness {
  const streams: FakeStream[] = [];
  const bootstrapMock = vi.fn<() => Promise<BootstrapPayload>>().mockResolvedValue(initialBootstrap);
  const listNodesMock = vi.fn<() => Promise<DeviceNodeRecord[]>>().mockResolvedValue([...initialBootstrap.fleet.nodes]);
  const listRequestsMock = vi.fn<() => Promise<FleetLeaseRequest[]>>().mockResolvedValue([...initialBootstrap.fleet.requests]);
  const listLeasesMock = vi.fn<() => Promise<CapabilityLease[]>>().mockResolvedValue([...initialBootstrap.fleet.leases]);
  const setGrantsMock = vi.fn<
    (deviceId: string, scopes: readonly ("device:inference" | "device:exec" | "device:admin")[]) => Promise<DeviceNodeRecord | null>
  >().mockImplementation(async (deviceId, scopes) => makeNode({ id: deviceId, grants: [...scopes] }));
  const requestLeaseMock = vi.fn<ControlPlaneTransport["fleet"]["requestLease"]>().mockImplementation(async (input): Promise<CapabilityLeaseRequest> => ({
    id: "req-1",
    deviceId: input.deviceId,
    requestedBy: "demo-owner",
    scopes: input.scopes,
    requestedAtMs: BASE_TIME,
    durationMs: input.durationMs,
    reason: input.reason,
  }));
  const approveLeaseMock = vi.fn<(requestId: string) => Promise<CapabilityLease>>();
  const denyLeaseMock = vi.fn<(requestId: string) => Promise<FleetLeaseRequest>>();
  const revokeLeaseMock = vi.fn<ControlPlaneTransport["fleet"]["revokeLease"]>();
  const revokeAllMock = vi.fn<ControlPlaneTransport["fleet"]["revokeAll"]>().mockResolvedValue([]);

  const listProvidersMock = vi.fn<() => Promise<ProviderConnection[]>>().mockResolvedValue(
    Object.values(initialBootstrap.providers.entries).map((entry) => entry.connection),
  );
  const oauthStartMock = vi.fn<(provider: "codex" | "gemini") => Promise<OAuthStart>>();
  const oauthLoopbackMock = vi.fn<(url: string) => Promise<LoopbackGrant>>();
  const oauthCallbackMock = vi.fn<(provider: "codex" | "gemini", params: { code: string; state: string }) => Promise<ProviderConnection>>();
  const oauthDisconnectMock = vi.fn<(provider: "codex" | "gemini") => Promise<void>>().mockResolvedValue(undefined);
  const testProviderMock = vi.fn<(provider: "codex" | "gemini" | "workers_ai" | "local_node") => Promise<ProviderTestResult>>();
  const savePolicyMock = vi.fn<(policy: RoutingPolicy) => Promise<RoutingPolicy>>().mockImplementation(async (policy) => policy);

  const listSessionsMock = vi.fn<() => Promise<SessionSummary[]>>().mockResolvedValue(
    initialBootstrap.console.sessions.map((session) => ({ id: session.id, title: "Demo session" })),
  );
  const createSessionMock = vi.fn<(title: string) => Promise<SessionSummary>>().mockImplementation(async (title) => ({
    id: "11111111-1111-4111-8111-111111111111",
    title,
  }));
  const getSessionMock = vi.fn<(sessionId: string) => Promise<ConsoleSession>>();
  const runTurnMock = vi.fn<(sessionId: string, input: { prompt: string }) => Promise<TurnResult>>();

  const querySpansMock = vi.fn<() => Promise<TraceSpan[]>>().mockResolvedValue([...initialBootstrap.traces.spans]);
  const queryRepairsMock = vi.fn<() => Promise<LintRepairEntry[]>>().mockResolvedValue([]);
  const queryAuditMock = vi.fn<() => Promise<IamAuditLog[]>>().mockResolvedValue([...initialBootstrap.iam.auditLog]);

  const transport: ControlPlaneTransport = {
    bootstrap: bootstrapMock,
    seed: bootstrapMock,
    fleet: {
      listNodes: listNodesMock,
      listRequests: listRequestsMock,
      listLeases: listLeasesMock,
      setGrants: setGrantsMock,
      requestLease: requestLeaseMock,
      approveLease: approveLeaseMock,
      denyLease: denyLeaseMock,
      revokeLease: revokeLeaseMock,
      revokeAll: revokeAllMock,
    },
    providers: {
      list: listProvidersMock,
      oauthStart: oauthStartMock,
      oauthLoopbackAuthorize: oauthLoopbackMock,
      oauthCallback: oauthCallbackMock,
      oauthDisconnect: oauthDisconnectMock,
      test: testProviderMock,
      saveRoutingPolicy: savePolicyMock,
    },
    sessions: {
      list: listSessionsMock,
      create: createSessionMock,
      get: getSessionMock,
      runTurn: runTurnMock,
      openStream: (sessionId: string, handlers: SessionStreamHandlers): SessionStreamHandle => {
        let open = false;
        const stream: FakeStream = {
          sessionId,
          sent: [],
          closed: false,
          send(command) {
            if (!stream.closed && open) stream.sent.push(command);
          },
          close() {
            stream.closed = true;
            open = false;
          },
          isOpen() {
            return !stream.closed && open;
          },
          setOpen(next) {
            open = next;
            handlers.onStatus(next ? "open" : "closed");
          },
          emitStatus(status) {
            open = status === "open";
            handlers.onStatus(status);
          },
          emitFrame(frame) {
            handlers.onFrame(frame);
          },
        };
        streams.push(stream);
        handlers.onStatus("connecting");
        return stream;
      },
    },
    traces: {
      querySpans: querySpansMock,
      queryRepairs: queryRepairsMock,
      queryAudit: queryAuditMock,
    },
  };

  return {
    transport,
    streams,
    bootstrapMock,
    listNodesMock,
    listRequestsMock,
    listLeasesMock,
    setGrantsMock,
    approveLeaseMock,
    denyLeaseMock,
    oauthStartMock,
    oauthLoopbackMock,
    oauthCallbackMock,
    oauthDisconnectMock,
    listProvidersMock,
    testProviderMock,
    savePolicyMock,
    listSessionsMock,
    createSessionMock,
    getSessionMock,
    runTurnMock,
    querySpansMock,
    queryRepairsMock,
    queryAuditMock,
  };
}

describe("ControlPlaneController", () => {
  it("hydrates bootstrap state, computes serverNow clock skew, and exposes capabilities", async () => {
    const clock = new FakeClock(BASE_TIME);
    const bootstrap = makeBootstrap({
      serverTimeMs: BASE_TIME + 12_500,
      capabilities: { local: true, testSeed: false },
    });
    const fake = createFakeTransport(bootstrap);
    const controller = createControlPlaneController(fake.transport, clock.deps());

    await controller.commands.refresh();

    const snapshot = controller.getSnapshot();
    expect(snapshot.state.bootstrapped).toBe(true);
    expect(snapshot.capabilities).toEqual({ local: true, testSeed: false });
    expect(snapshot.serverNow(BASE_TIME)).toBe(BASE_TIME + 12_500);
    expect(snapshot.serverNow(BASE_TIME + 3_000)).toBe(BASE_TIME + 15_500);
    expect(snapshot.sessionTitles).toEqual([{ id: bootstrap.console.sessions[0]?.id, title: "Demo session" }]);
    expect(controller.can("fleet:approve_lease")).toBe(true);
    controller.dispose();
  });

  it("connects Console WebSocket in non-local Access mode even when localStorage role differs from server role", async () => {
    const clock = new FakeClock(BASE_TIME);
    const accessBootstrap = makeBootstrap({
      capabilities: { local: false, testSeed: false },
      iam: {
        activeUserId: "alice@example.com",
        activeRole: "operator",
        members: [{ userId: "alice@example.com", role: "operator" }],
        auditLog: [],
      },
    });
    const fake = createFakeTransport(accessBootstrap);
    // Simulate stale localStorage role ("owner") disagreeing with Access-assigned "operator".
    const controller = createControlPlaneController(fake.transport, {
      ...clock.deps(),
      initialIdentity: { role: "owner", actor: "demo-owner" },
    });

    await controller.commands.refresh();

    expect(controller.getSnapshot().capabilities).toEqual({ local: false, testSeed: false });
    expect(controller.can("session:run")).toBe(true);
    expect(controller.can("fleet:approve_lease")).toBe(false);
    expect(fake.streams).toHaveLength(1);
    expect(controller.getSnapshot().socketStatus).toBe("connecting");
    fake.streams[0]?.setOpen(true);
    expect(controller.getSnapshot().socketStatus).toBe("open");

    // In Access mode, a viewer assigned by the server must NOT connect to the Console WebSocket.
    const viewerBootstrap = makeBootstrap({
      capabilities: { local: false, testSeed: false },
      iam: {
        activeUserId: "bob@example.com",
        activeRole: "viewer",
        members: [{ userId: "bob@example.com", role: "viewer" }],
        auditLog: [],
      },
    });
    const viewerFake = createFakeTransport(viewerBootstrap);
    const viewerController = createControlPlaneController(viewerFake.transport, {
      ...clock.deps(),
      initialIdentity: { role: "owner", actor: "demo-owner" },
    });
    await viewerController.commands.refresh();
    expect(viewerFake.streams).toHaveLength(0);
    expect(viewerController.getSnapshot().socketStatus).toBe("idle");

    controller.dispose();
    viewerController.dispose();
  });

  it("deduplicates concurrent refresh() calls for the same identity", async () => {
    const clock = new FakeClock(BASE_TIME);
    const bootstrap = makeBootstrap();
    let resolveBootstrap: ((value: BootstrapPayload) => void) | undefined;
    const fake = createFakeTransport(bootstrap);
    fake.bootstrapMock.mockImplementationOnce(() => new Promise<BootstrapPayload>((resolve) => {
      resolveBootstrap = resolve;
    }));

    const controller = createControlPlaneController(fake.transport, clock.deps());
    const first = controller.commands.refresh();
    const second = controller.commands.refresh();

    expect(controller.isPending({ kind: "refresh" })).toBe(true);
    expect(fake.bootstrapMock).toHaveBeenCalledTimes(1);

    resolveBootstrap?.(bootstrap);
    await Promise.all([first, second]);

    expect(controller.isPending({ kind: "refresh" })).toBe(false);
    expect(fake.bootstrapMock).toHaveBeenCalledTimes(1);

    // Subsequent refresh after completion triggers a fresh call.
    await controller.commands.refresh();
    expect(fake.bootstrapMock).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it("applies setGrants optimistically and rolls back via fleet/sync on 403 error", async () => {
    const clock = new FakeClock(BASE_TIME);
    const initialNode = makeNode({ grants: ["device:inference", "device:exec", "device:admin"] });
    const fake = createFakeTransport(makeBootstrap({ fleet: { nodes: [initialNode], requests: [], leases: [] } }));

    let rejectPut: ((error: unknown) => void) | undefined;
    fake.setGrantsMock.mockImplementationOnce(() => new Promise<DeviceNodeRecord | null>((_resolve, reject) => {
      rejectPut = reject;
    }));

    const controller = createControlPlaneController(fake.transport, clock.deps());
    await controller.commands.refresh();

    const mutation = controller.commands.fleet.setGrants("arch-hypr-gpu01", ["device:inference"]);
    // Optimistically updated before server responds.
    expect(controller.getSnapshot().state.fleet.nodes[0]?.grants).toEqual(["device:inference"]);
    expect(controller.isPending({ kind: "setGrants", deviceId: "arch-hypr-gpu01" })).toBe(true);

    rejectPut?.(new ApiRequestError(403, "Forbidden"));
    await mutation;

    expect(controller.isPending({ kind: "setGrants", deviceId: "arch-hypr-gpu01" })).toBe(false);
    // Rolled back from server snapshot via fleet/sync.
    expect(controller.getSnapshot().state.fleet.nodes[0]?.grants).toEqual(["device:inference", "device:exec", "device:admin"]);
    const notice = controller.getSnapshot().state.notices.at(-1);
    expect(notice?.severity).toBe("error");
    expect(notice?.message).toContain("Forbidden (403)");
    controller.dispose();
  });

  it("updates state.fleet immediately on approveGuardrail and denyGuardrail while on Console", async () => {
    const clock = new FakeClock(BASE_TIME);
    const fake = createFakeTransport(makeBootstrap({ serverTimeMs: BASE_TIME }));
    const controller = createControlPlaneController(fake.transport, clock.deps());
    await controller.commands.refresh();
    controller.commands.navigate("console", false);

    // Approve guardrail even when state.fleet.requests has not been refetched since the turn started.
    const issuedLease: CapabilityLease = {
      id: "lease-guardrail-1",
      requestId: "approval-1",
      deviceId: "arch-hypr-gpu01",
      scopes: ["device:exec"],
      issuedAtMs: BASE_TIME,
      expiresAtMs: BASE_TIME + 300_000,
      status: "active",
      token: "secret-jwt-should-be-stripped",
    };
    fake.approveLeaseMock.mockResolvedValueOnce(issuedLease);

    const approved = await controller.commands.console.approveGuardrail("approval-1");
    expect(approved).toBeDefined();
    expect("token" in (approved ?? {})).toBe(false);

    const afterApprove = controller.getSnapshot();
    expect(selectActiveLeases(afterApprove.state.fleet, afterApprove.serverNow(clock.nowMs))).toHaveLength(1);
    expect(afterApprove.state.fleet.leases[0]?.token).toBeUndefined();

    // Deny guardrail updates state.fleet.requests immediately as well.
    const deniedRequest: FleetLeaseRequest = {
      request: {
        id: "approval-2",
        deviceId: "arch-hypr-gpu01",
        requestedBy: "demo-owner",
        scopes: ["device:exec"],
        requestedAtMs: BASE_TIME,
        durationMs: 300_000,
        reason: "fs.write",
      },
      status: "denied",
    };
    fake.denyLeaseMock.mockResolvedValueOnce(deniedRequest);

    await controller.commands.console.denyGuardrail("approval-2");
    expect(controller.getSnapshot().state.fleet.requests).toContainEqual(deniedRequest);
    controller.dispose();
  });

  it("schedules and fires lease-expiry timers on the server clock and cleans up on dispose()", async () => {
    const clock = new FakeClock(BASE_TIME);
    const leaseShort: CapabilityLease = {
      id: "lease-short",
      requestId: "req-short",
      deviceId: "arch-hypr-gpu01",
      scopes: ["device:inference"],
      issuedAtMs: BASE_TIME + 1_000,
      expiresAtMs: BASE_TIME + 11_000, // expires 10s after serverTimeMs
      status: "active",
    };
    const leaseLong: CapabilityLease = {
      id: "lease-long",
      requestId: "req-long",
      deviceId: "arch-hypr-gpu01",
      scopes: ["device:exec"],
      issuedAtMs: BASE_TIME + 1_000,
      expiresAtMs: BASE_TIME + 61_000, // expires 60s after serverTimeMs
      status: "active",
    };
    const fake = createFakeTransport(makeBootstrap({
      serverTimeMs: BASE_TIME + 1_000,
      fleet: { nodes: [makeNode()], requests: [], leases: [leaseLong, leaseShort] },
    }));
    const controller = createControlPlaneController(fake.transport, clock.deps());
    await controller.commands.refresh();

    expect(clock.pendingCount()).toBe(1);
    expect(selectActiveLeases(controller.getSnapshot().state.fleet, controller.getSnapshot().serverNow())).toHaveLength(2);

    // Advance 10s: leaseShort expires and a new timer is scheduled for leaseLong.
    clock.advance(10_000);
    expect(controller.getSnapshot().state.fleet.leases.find(({ id }) => id === "lease-short")?.status).toBe("expired");
    expect(controller.getSnapshot().state.fleet.leases.find(({ id }) => id === "lease-long")?.status).toBe("active");
    expect(clock.pendingCount()).toBe(1);

    // Dispose clears remaining timer and closes active stream.
    controller.dispose();
    expect(clock.pendingCount()).toBe(0);
    expect(fake.streams[0]?.closed).toBe(true);
  });

  it("sends 'sync' on cf_agent_state run mismatch and reconciles via fallback snapshot on sendPrompt", async () => {
    const clock = new FakeClock(BASE_TIME);
    const session = makeSession();
    const fake = createFakeTransport(makeBootstrap({ console: { activeSessionId: session.id, sessions: [session] } }));
    const controller = createControlPlaneController(fake.transport, clock.deps());
    await controller.commands.refresh();

    const stream = fake.streams[0];
    expect(stream).toBeDefined();
    stream?.setOpen(true);

    // cf_agent_state announcing a run id not present locally triggers "sync".
    stream?.emitFrame({ type: "cf_agent_state", runId: "run-99" });
    expect(stream?.sent).toEqual(["sync"]);

    // Receiving session_snapshot updates console state via console/upsertSession.
    const syncedSession: WireConsoleSession = {
      id: session.id,
      messages: [{ id: "msg-1", role: "user", content: "Hello", createdAtMs: BASE_TIME }],
      run: {
        id: "run-99",
        status: "streaming",
        thought: "",
        text: "",
        routing: null,
        nodeScores: [],
        pinnedTools: [],
        toolHits: [],
        invocations: [],
        results: [],
        repairs: [],
        approvals: [],
        terminal: "",
        browser: "",
        error: null,
      },
    };
    stream?.emitFrame({ type: "session_snapshot", session: syncedSession });
    expect(controller.getSnapshot().state.console.sessions[0]?.run?.id).toBe("run-99");

    // Duplicate cf_agent_state for the same run id does NOT resend "sync".
    stream?.emitFrame({ type: "cf_agent_state", runId: "run-99" });
    expect(stream?.sent).toEqual(["sync"]);

    // sendPrompt whose runId was missed over WS fetches fallback snapshot via sessions.get().
    const fallbackSession: WireConsoleSession = {
      ...syncedSession,
      run: { ...syncedSession.run!, id: "run-100", status: "done", text: "Done via fallback" },
    };
    fake.runTurnMock.mockResolvedValueOnce({ runId: "run-100", status: "done", events: [] });
    fake.getSessionMock.mockResolvedValueOnce(fallbackSession);

    await controller.commands.console.sendPrompt("Run fallback check");
    expect(fake.getSessionMock).toHaveBeenCalledWith(session.id);
    expect(controller.getSnapshot().state.console.sessions[0]?.run?.id).toBe("run-100");
    expect(controller.getSnapshot().state.console.sessions[0]?.run?.text).toBe("Done via fallback");
    controller.dispose();
  });

  it("handles OAuth loopback and redirect modes and preserves state on disconnect failure", async () => {
    const clock = new FakeClock(BASE_TIME);
    const redirectSpy = vi.fn<(url: string) => void>();
    const fake = createFakeTransport(makeBootstrap());
    const controller = createControlPlaneController(fake.transport, { ...clock.deps(), redirect: redirectSpy });
    await controller.commands.refresh();

    // 1. Loopback flow: pre-parses PKCE preview fields without redirecting.
    const loopbackUrl = "http://127.0.0.1:8787/api/oauth/codex/loopback/authorize?" + new URLSearchParams({
      client_id: "cloud-weave-loopback",
      scope: "openid email",
      code_challenge_method: "S256",
      code_challenge: "B".repeat(43),
      redirect_uri: "http://127.0.0.1:8787/api/oauth/codex/callback",
      state: "C".repeat(43),
    }).toString();
    fake.oauthStartMock.mockResolvedValueOnce({
      provider: "codex",
      state: "C".repeat(43),
      authorizationUrl: loopbackUrl,
      mode: "loopback",
    });

    await controller.commands.providers.connect("codex");
    expect(redirectSpy).not.toHaveBeenCalled();
    expect(controller.getSnapshot().pendingOAuth).toEqual({
      providerId: "codex",
      state: "C".repeat(43),
      authorizationUrl: loopbackUrl,
      mode: "loopback",
      preview: {
        clientId: "cloud-weave-loopback",
        scope: "openid email",
        codeChallengeMethod: "S256",
        codeChallenge: "B".repeat(43),
        redirectUri: "http://127.0.0.1:8787/api/oauth/codex/callback",
      },
    });

    const connectedCodex: ProviderConnection = {
      providerId: "codex",
      authMode: "oauth_pkce",
      status: "connected",
      accountLabel: "codex@loopback.local",
      scopes: ["openid", "email"],
      lastValidatedAt: new Date(BASE_TIME).toISOString(),
      encryptedAtRest: true,
    };
    fake.oauthLoopbackMock.mockResolvedValueOnce({
      code: "loopback-code",
      state: "C".repeat(43),
      redirectUri: "http://127.0.0.1:8787/api/oauth/codex/callback",
    });
    fake.oauthCallbackMock.mockResolvedValueOnce(connectedCodex);
    fake.listProvidersMock.mockResolvedValueOnce([connectedCodex]);

    await controller.commands.providers.completeOAuth();
    expect(controller.getSnapshot().pendingOAuth).toBeNull();
    expect(controller.getSnapshot().state.providers.entries.codex.connection.status).toBe("connected");

    // 2. Disconnect failure surfaces error notice without wiping connected state.
    fake.oauthDisconnectMock.mockRejectedValueOnce(new ApiRequestError(403, "Forbidden"));
    await controller.commands.providers.disconnect("codex");
    expect(controller.getSnapshot().state.providers.entries.codex.connection.status).toBe("connected");
    expect(controller.getSnapshot().state.notices.at(-1)?.severity).toBe("error");

    // 3. Redirect mode invokes deps.redirect and does not open loopback dialog.
    const redirectUrl = "https://accounts.google.com/o/oauth2/v2/auth?state=" + "D".repeat(43);
    fake.oauthStartMock.mockResolvedValueOnce({
      provider: "gemini",
      state: "D".repeat(43),
      authorizationUrl: redirectUrl,
      mode: "redirect",
    });
    await controller.commands.providers.connect("gemini");
    expect(redirectSpy).toHaveBeenCalledWith(redirectUrl);
    expect(controller.getSnapshot().pendingOAuth).toBeNull();
    expect(controller.getSnapshot().state.providers.entries.gemini.connection.status).toBe("connecting");
    controller.dispose();
  });

  it("loads spans and standalone repairs via traces/setRepairs and aligns repairedOnly filtering across KPIs and rows", async () => {
    const clock = new FakeClock(BASE_TIME);
    const spanRepair = {
      id: "rep-span-1",
      toolName: "fs.write",
      path: "$arguments.pth",
      reason: "Renamed key to path",
      before: { pth: "a.txt" },
      after: { path: "a.txt" },
    };
    const standaloneRepair: LintRepairEntry = {
      traceId: "trace-standalone",
      repair: {
        id: "rep-standalone-1",
        toolName: "fs.read",
        path: "$tool",
        reason: "Normalized alias",
        before: "fs_read",
        after: "fs.read",
      },
    };
    const spans: TraceSpan[] = [
      {
        traceId: "trace-1",
        spanId: "span-lint",
        name: "session.lint",
        kind: "internal",
        service: "control-plane",
        status: "ok",
        startTimeMs: BASE_TIME,
        endTimeMs: BASE_TIME + 40,
        durationMs: 40,
        tokensIn: 100,
        tokensOut: 50,
        attributes: {},
        lintRepairs: [spanRepair],
      },
      {
        traceId: "trace-1",
        spanId: "span-turn",
        name: "session.turn",
        kind: "server",
        service: "control-plane",
        status: "ok",
        startTimeMs: BASE_TIME,
        endTimeMs: BASE_TIME + 200,
        durationMs: 200,
        tokensIn: 300,
        tokensOut: 100,
        attributes: {},
        lintRepairs: [],
      },
    ];

    const fake = createFakeTransport(makeBootstrap());
    fake.querySpansMock.mockResolvedValue(spans);
    fake.queryRepairsMock.mockResolvedValue([standaloneRepair, { traceId: "trace-1", spanId: "span-lint", repair: spanRepair }]);

    const controller = createControlPlaneController(fake.transport, clock.deps());
    await controller.commands.refresh();
    await controller.commands.traces.refresh();

    const tracesAfterRefresh = controller.getSnapshot().state.traces;
    expect(tracesAfterRefresh.spans).toHaveLength(2);
    expect(tracesAfterRefresh.standaloneRepairs).toHaveLength(2);

    // selectTraceRepairs deduplicates embedded span repairs and keeps standalone repairs.
    const mergedRepairs = selectTraceRepairs(tracesAfterRefresh.spans, tracesAfterRefresh.standaloneRepairs);
    expect(mergedRepairs.map((entry) => entry.repair.id)).toEqual(["rep-span-1", "rep-standalone-1"]);

    // Before repairedOnly filter: 2 spans, 550 total tokens.
    expect(selectFilteredSpans(tracesAfterRefresh)).toHaveLength(2);
    expect(selectTraceKpis(tracesAfterRefresh).totalTokens).toBe(550);

    // After repairedOnly filter in traces.filter: both table rows and KPIs reflect only the 1 repaired span (150 tokens).
    controller.commands.traces.setFilter({ repairedOnly: true });
    const filteredState = controller.getSnapshot().state.traces;
    expect(selectFilteredSpans(filteredState).map((span) => span.spanId)).toEqual(["span-lint"]);
    expect(selectTraceKpis(filteredState).totalTokens).toBe(150);
    expect(selectTraceKpis(filteredState).repairCount).toBe(1);
    controller.dispose();
  });
});
