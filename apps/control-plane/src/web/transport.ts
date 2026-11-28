import {
  BootstrapPayloadSchema, CapabilityLeaseRequestSchema, CapabilityLeaseSchema, ConsoleSessionSchema, DeviceNodeRecordSchema,
  FleetLeaseRequestSchema, IamAuditLogSchema, LintRepairEntrySchema, LintRepairRecordSchema, LoopbackGrantSchema,
  OAuthStartSchema, ProviderConnectionSchema, ProviderTestResultSchema, PublicCapabilityLeaseSchema, RoutingPolicySchema,
  SessionAgentFrameSchema, SessionClientCommandSchema, SessionSummarySchema, TraceSpanSchema, TurnInputSchema, TurnResultSchema,
} from "@cloud-weave/protocol";
import type {
  BootstrapPayload, CapabilityLease, CapabilityLeaseRequest, ConsoleSession, DeviceGrantScope, DeviceNodeRecord,
  FleetLeaseRequest, IamAuditLog, LintRepairEntry, LoopbackGrant, OAuthProvider, OAuthStart, ProviderConnection,
  ProviderId, ProviderTestResult, PublicCapabilityLease, Role, RoutingPolicy, SessionAgentFrame, SessionClientCommand,
  SessionSummary, TraceSpan, TurnInput, TurnResult,
} from "@cloud-weave/protocol";
import { z } from "zod";

/** Each role in the local switcher acts as its own principal so server RBAC and session ownership line up. */
export const actorForRole: Record<Role, string> = {
  owner: "demo-owner", admin: "demo-admin", operator: "demo-operator", viewer: "demo-viewer",
};

export interface Identity {
  role: Role;
  actor: string;
}

export class ApiRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export type SocketStatus = "idle" | "connecting" | "open" | "closed";

export type SessionStreamFrame =
  | SessionAgentFrame
  | { type: "cf_agent_state"; runId: string | null };

export interface SessionStreamHandlers {
  onStatus: (status: SocketStatus) => void;
  onFrame: (frame: SessionStreamFrame) => void;
}

export interface SessionStreamHandle {
  send(command: SessionClientCommand): void;
  close(): void;
  isOpen(): boolean;
}

export interface LeaseRequestInput {
  deviceId: string;
  scopes: DeviceGrantScope[];
  durationMs: number;
  reason?: string;
}

export interface ControlPlaneTransport {
  bootstrap(): Promise<BootstrapPayload>;
  seed(nowMs: number): Promise<BootstrapPayload>;
  fleet: {
    listNodes(): Promise<DeviceNodeRecord[]>;
    listRequests(): Promise<FleetLeaseRequest[]>;
    listLeases(): Promise<PublicCapabilityLease[]>;
    setGrants(deviceId: string, scopes: readonly DeviceGrantScope[]): Promise<DeviceNodeRecord | null>;
    requestLease(input: LeaseRequestInput): Promise<CapabilityLeaseRequest>;
    approveLease(requestId: string): Promise<CapabilityLease>;
    denyLease(requestId: string): Promise<FleetLeaseRequest>;
    revokeLease(leaseId: string): Promise<PublicCapabilityLease>;
    revokeAll(deviceId?: string): Promise<PublicCapabilityLease[]>;
  };
  providers: {
    list(): Promise<ProviderConnection[]>;
    oauthStart(provider: OAuthProvider): Promise<OAuthStart>;
    oauthLoopbackAuthorize(authorizationUrl: string): Promise<LoopbackGrant>;
    oauthCallback(provider: OAuthProvider, params: { code: string; state: string }): Promise<ProviderConnection>;
    oauthDisconnect(provider: OAuthProvider): Promise<void>;
    test(provider: ProviderId): Promise<ProviderTestResult>;
    saveRoutingPolicy(policy: RoutingPolicy): Promise<RoutingPolicy>;
  };
  sessions: {
    list(): Promise<SessionSummary[]>;
    create(title: string): Promise<SessionSummary>;
    get(sessionId: string): Promise<ConsoleSession>;
    runTurn(sessionId: string, input: TurnInput): Promise<TurnResult>;
    openStream(sessionId: string, handlers: SessionStreamHandlers): SessionStreamHandle;
  };
  traces: {
    querySpans(): Promise<TraceSpan[]>;
    queryRepairs(): Promise<LintRepairEntry[]>;
    queryAudit(): Promise<IamAuditLog[]>;
  };
}

const ErrorBodySchema = z.object({ error: z.string() });
const NoContentSchema = z.null();
const RepairsResponseSchema = z.array(z.union([LintRepairEntrySchema, LintRepairRecordSchema]));

function extractErrorMessage(payload: unknown): string | undefined {
  return ErrorBodySchema.safeParse(payload).data?.error;
}

function parseCfAgentStateFrame(payload: unknown): { type: "cf_agent_state"; runId: string | null } | null {
  if (typeof payload !== "object" || payload === null) return null;
  if (!("type" in payload) || payload.type !== "cf_agent_state") return null;
  if (!("state" in payload) || typeof payload.state !== "object" || payload.state === null) {
    return { type: "cf_agent_state", runId: null };
  }
  const state = payload.state;
  if (!("run" in state) || typeof state.run !== "object" || state.run === null) {
    return { type: "cf_agent_state", runId: null };
  }
  const run = state.run;
  return { type: "cf_agent_state", runId: "id" in run && typeof run.id === "string" && run.id ? run.id : null };
}

export function sessionSocketUrl(sessionId: string, identity: Identity): string {
  const url = new URL(`/agents/session-do/${sessionId}`, location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.search = new URLSearchParams({ actor: identity.actor, role: identity.role }).toString();
  return url.href;
}

export function describeError(error: unknown): { status: number | null; message: string } {
  if (error instanceof ApiRequestError) {
    const message = error.status === 403 ? `Forbidden (403): ${error.message}` : `${error.message} (${error.status})`;
    return { status: error.status, message };
  }
  return { status: null, message: error instanceof Error ? error.message : "Request failed" };
}

export function createBrowserTransport(getIdentity: () => Identity): ControlPlaneTransport {
  async function request<T>(path: string, schema: z.ZodType<T>, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const identity = getIdentity();
    const response = await fetch(path, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: {
        "Content-Type": "application/json",
        "X-Cloud-Weave-Actor": identity.actor,
        "X-Cloud-Weave-Role": identity.role,
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const text = await response.text();
    let payload: unknown = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        if (!response.ok) throw new ApiRequestError(response.status, response.statusText);
        throw new Error(`Invalid JSON response from ${path}`);
      }
    }
    if (!response.ok) {
      throw new ApiRequestError(response.status, extractErrorMessage(payload) ?? response.statusText);
    }
    return schema.parse(payload);
  }

  return {
    bootstrap: () => request("/api/bootstrap", BootstrapPayloadSchema),
    seed: (nowMs) => request("/api/seed", BootstrapPayloadSchema, { body: { nowMs } }),
    fleet: {
      listNodes: () => request("/api/fleet/nodes", z.array(DeviceNodeRecordSchema)),
      listRequests: () => request("/api/fleet/lease-requests", z.array(FleetLeaseRequestSchema)),
      listLeases: () => request("/api/fleet/leases", z.array(PublicCapabilityLeaseSchema)),
      setGrants: (deviceId, scopes) =>
        request(`/api/fleet/nodes/${deviceId}/grants`, DeviceNodeRecordSchema.nullable(), { method: "PUT", body: { scopes } }),
      requestLease: (input) => request("/api/fleet/leases/request", CapabilityLeaseRequestSchema, { body: input }),
      approveLease: (requestId) => request(`/api/fleet/leases/${requestId}/approve`, CapabilityLeaseSchema, { body: {} }),
      denyLease: (requestId) => request(`/api/fleet/leases/${requestId}/deny`, FleetLeaseRequestSchema, { body: {} }),
      revokeLease: (leaseId) => request(`/api/fleet/leases/${leaseId}/revoke`, PublicCapabilityLeaseSchema, { body: {} }),
      revokeAll: (deviceId) =>
        request("/api/fleet/leases/revoke-all", z.array(PublicCapabilityLeaseSchema), { body: deviceId ? { deviceId } : {} }),
    },
    providers: {
      list: () => request("/api/providers", z.array(ProviderConnectionSchema)),
      oauthStart: (provider) => request(`/api/oauth/${provider}/start`, OAuthStartSchema, { body: {} }),
      oauthLoopbackAuthorize: (authorizationUrl) => {
        const parsed = new URL(authorizationUrl);
        return request(`${parsed.pathname}${parsed.search}`, LoopbackGrantSchema);
      },
      oauthCallback: (provider, params) => {
        const query = new URLSearchParams({ code: params.code, state: params.state });
        return request(`/api/oauth/${provider}/callback?${query}`, ProviderConnectionSchema);
      },
      oauthDisconnect: async (provider) => {
        await request(`/api/oauth/${provider}/disconnect`, NoContentSchema, { body: {} });
      },
      test: (provider) => request(`/api/providers/${provider}/test`, ProviderTestResultSchema, { body: {} }),
      saveRoutingPolicy: (policy) => request("/api/providers/routing-policy", RoutingPolicySchema, { method: "PUT", body: policy }),
    },
    sessions: {
      list: () => request("/api/sessions", z.array(SessionSummarySchema)),
      create: (title) => request("/api/sessions", SessionSummarySchema, { body: { title } }),
      get: (sessionId) => request(`/api/sessions/${sessionId}`, ConsoleSessionSchema),
      runTurn: (sessionId, input) =>
        request(`/api/sessions/${sessionId}/turns`, TurnResultSchema, { body: TurnInputSchema.parse(input) }),
      openStream: (sessionId, handlers) => {
        const ws = new WebSocket(sessionSocketUrl(sessionId, getIdentity()));
        let closed = false;
        handlers.onStatus("connecting");

        ws.addEventListener("open", () => {
          if (!closed) handlers.onStatus("open");
        });
        ws.addEventListener("close", () => {
          if (!closed) handlers.onStatus("closed");
        });
        ws.addEventListener("message", (message: MessageEvent<unknown>) => {
          if (closed || typeof message.data !== "string") return;
          let payload: unknown;
          try {
            payload = JSON.parse(message.data);
          } catch {
            return;
          }
          const agentFrame = SessionAgentFrameSchema.safeParse(payload);
          if (agentFrame.success) {
            handlers.onFrame(agentFrame.data);
            return;
          }
          const sdkFrame = parseCfAgentStateFrame(payload);
          if (sdkFrame) handlers.onFrame(sdkFrame);
        });

        return {
          send(command) {
            const validated = SessionClientCommandSchema.parse(command);
            if (!closed && ws.readyState === WebSocket.OPEN) ws.send(validated);
          },
          close() {
            if (closed) return;
            closed = true;
            // Closing a socket mid-handshake logs a browser error, so let it open first.
            if (ws.readyState === WebSocket.CONNECTING) ws.addEventListener("open", () => ws.close());
            else ws.close();
          },
          isOpen() {
            return !closed && ws.readyState === WebSocket.OPEN;
          },
        };
      },
    },
    traces: {
      querySpans: () => request("/api/traces", z.array(TraceSpanSchema)),
      queryRepairs: async () => {
        const items = await request("/api/traces/repairs", RepairsResponseSchema);
        return items.map((item): LintRepairEntry => ("repair" in item ? item : { repair: item }));
      },
      queryAudit: () => request("/api/traces/audit", z.array(IamAuditLogSchema)),
    },
  };
}
