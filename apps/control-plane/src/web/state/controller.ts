import {
  hasPermission, initialRootAppState, rootAppReducer, stripLeaseToken,
} from "@cloud-weave/protocol";
import type {
  AppNotice, AppRoute, BootstrapCapabilities, BootstrapPayload, CapabilityLeaseRequest, DeviceGrantScope,
  OAuthProvider, OAuthStart, Permission, ProviderId, PublicCapabilityLease, Role, RootAppAction, RootAppState,
  RoutingPolicy, SessionSummary, SpanKey, TraceFilter, TracesTab, TurnResult,
} from "@cloud-weave/protocol";
import { actorForRole, describeError } from "../transport.js";
import type {
  ControlPlaneTransport, Identity, LeaseRequestInput, SessionStreamFrame, SessionStreamHandle, SocketStatus,
} from "../transport.js";

export type PendingOp =
  | { kind: "refresh" }
  | { kind: "seed" }
  | { kind: "fleet" }
  | { kind: "traces" }
  | { kind: "leaseRequest" }
  | { kind: "approveLease"; requestId: string }
  | { kind: "denyLease"; requestId: string }
  | { kind: "revokeLease"; leaseId: string }
  | { kind: "revokeAll" }
  | { kind: "setGrants"; deviceId: string }
  | { kind: "oauth"; providerId: OAuthProvider }
  | { kind: "testProvider"; providerId: ProviderId }
  | { kind: "disconnectProvider"; providerId: OAuthProvider }
  | { kind: "savePolicy" }
  | { kind: "newSession" }
  | { kind: "runTurn" };

export interface PendingOAuthPreview {
  clientId: string | null;
  scope: string | null;
  codeChallengeMethod: string | null;
  codeChallenge: string | null;
  redirectUri: string | null;
}

export interface PendingOAuth {
  providerId: OAuthProvider;
  state: string;
  authorizationUrl: string;
  mode: OAuthStart["mode"];
  preview: PendingOAuthPreview;
}

export interface ControlPlaneSnapshot {
  readonly state: RootAppState;
  readonly identity: Identity;
  readonly capabilities: BootstrapCapabilities;
  readonly socketStatus: SocketStatus;
  readonly pendingOAuth: PendingOAuth | null;
  readonly sessionTitles: readonly SessionSummary[];
  serverNow(localNowMs?: number): number;
}

export interface ControlPlaneCommands {
  refresh(): Promise<void>;
  seed(): Promise<void>;
  navigate(route: AppRoute, refetch?: boolean): void;
  setIdentity(identity: Identity): void;
  setRole(role: Role): void;
  notify(severity: AppNotice["severity"], message: string): string;
  dismissNotice(id: string): void;
  readonly fleet: {
    refresh(): Promise<void>;
    requestLease(input: LeaseRequestInput): Promise<CapabilityLeaseRequest | undefined>;
    approveLease(requestId: string): Promise<PublicCapabilityLease | undefined>;
    denyLease(requestId: string): Promise<void>;
    revokeLease(leaseId: string): Promise<void>;
    revokeAll(): Promise<void>;
    setGrants(deviceId: string, grants: DeviceGrantScope[]): Promise<void>;
  };
  readonly providers: {
    refresh(): Promise<void>;
    connect(providerId: OAuthProvider): Promise<void>;
    completeOAuth(): Promise<void>;
    cancelOAuth(): void;
    test(providerId: ProviderId): Promise<void>;
    disconnect(providerId: OAuthProvider): Promise<void>;
    updatePolicy(patch: Partial<RoutingPolicy>): void;
    resetPolicy(): void;
    savePolicy(): Promise<void>;
  };
  readonly console: {
    switchSession(sessionId: string): void;
    newSession(title: string): Promise<SessionSummary | undefined>;
    sendPrompt(prompt: string): Promise<TurnResult | undefined>;
    approveGuardrail(approvalId: string): Promise<PublicCapabilityLease | undefined>;
    denyGuardrail(approvalId: string): Promise<void>;
  };
  readonly traces: {
    refresh(): Promise<void>;
    setFilter(filter: TraceFilter): void;
    selectSpan(span: SpanKey | null): void;
    setTab(tab: TracesTab): void;
  };
}

export interface ControlPlaneController {
  getSnapshot(): ControlPlaneSnapshot;
  subscribe(listener: () => void): () => void;
  isPending(op: PendingOp): boolean;
  can(permission: Permission): boolean;
  readonly commands: ControlPlaneCommands;
  dispose(): void;
}

export interface ControllerDeps {
  now?: () => number;
  setTimeout?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
  redirect?: (url: string) => void;
  initialIdentity?: Identity;
  persistRole?: (role: Role) => void;
}

function pendingOpKey(op: PendingOp): string {
  switch (op.kind) {
    case "refresh":
    case "seed":
    case "fleet":
    case "traces":
    case "leaseRequest":
    case "revokeAll":
    case "savePolicy":
    case "newSession":
    case "runTurn":
      return op.kind;
    case "approveLease":
      return `approve:${op.requestId}`;
    case "denyLease":
      return `deny:${op.requestId}`;
    case "revokeLease":
      return `revoke:${op.leaseId}`;
    case "setGrants":
      return `grants:${op.deviceId}`;
    case "oauth":
      return `oauth:${op.providerId}`;
    case "testProvider":
      return `test:${op.providerId}`;
    case "disconnectProvider":
      return `disconnect:${op.providerId}`;
  }
}

function parseOAuthPreview(authorizationUrl: string): PendingOAuthPreview {
  const params = new URL(authorizationUrl).searchParams;
  return {
    clientId: params.get("client_id"),
    scope: params.get("scope"),
    codeChallengeMethod: params.get("code_challenge_method"),
    codeChallenge: params.get("code_challenge"),
    redirectUri: params.get("redirect_uri"),
  };
}

function identityKeyOf(identity: Identity): string {
  return `${identity.role}:${identity.actor}`;
}

function toRootState(current: RootAppState, data: BootstrapPayload): Partial<Omit<RootAppState, "bootstrapped">> {
  const entries = { ...current.providers.entries };
  for (const [id, entry] of Object.entries(data.providers.entries)) {
    const providerId = id as ProviderId;
    entries[providerId] = { ...initialRootAppState.providers.entries[providerId], connection: entry.connection };
  }
  const activeSessionId = current.console.activeSessionId &&
    data.console.sessions.some(({ id }) => id === current.console.activeSessionId)
    ? current.console.activeSessionId
    : data.console.activeSessionId;

  return {
    iam: { ...initialRootAppState.iam, ...data.iam },
    fleet: {
      ...current.fleet,
      nodes: data.fleet.nodes,
      requests: data.fleet.requests,
      leases: data.fleet.leases.map(stripLeaseToken),
    },
    providers: {
      ...current.providers,
      entries,
      routingPolicy: data.providers.routingPolicy,
      savedRoutingPolicy: data.providers.routingPolicy,
      dirty: false,
    },
    console: { sessions: data.console.sessions, activeSessionId },
    traces: { ...current.traces, spans: data.traces.spans },
  };
}

export function createControlPlaneController(
  transport: ControlPlaneTransport,
  deps: ControllerDeps = {},
): ControlPlaneController {
  const now = deps.now ?? (() => Date.now());
  const scheduleTimer = deps.setTimeout ?? ((cb, delayMs) => globalThis.setTimeout(cb, delayMs));
  const cancelTimer = deps.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle));
  const redirect = deps.redirect ?? ((url: string) => {
    if (typeof location !== "undefined") location.assign(url);
  });

  let state: RootAppState = initialRootAppState;
  let identity: Identity = deps.initialIdentity ?? { role: "owner", actor: actorForRole.owner };
  let capabilities: BootstrapCapabilities = { local: false, testSeed: false };
  let serverOffsetMs = 0;
  let socketStatus: SocketStatus = "idle";
  let pendingOAuth: PendingOAuth | null = null;
  let sessionTitles: readonly SessionSummary[] = [];

  const pendingCounts = new Map<string, number>();
  const listeners = new Set<() => void>();
  let noticeCounter = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  let activeStream: { sessionId: string; identityKey: string; handle: SessionStreamHandle } | null = null;
  let inflightRefresh: { identityKey: string; task: Promise<void> } | null = null;

  const serverNow = (localNowMs = now()): number => localNowMs + serverOffsetMs;

  function buildSnapshot(): ControlPlaneSnapshot {
    const offset = serverOffsetMs;
    return {
      state,
      identity,
      capabilities,
      socketStatus,
      pendingOAuth,
      sessionTitles,
      serverNow: (localNowMs = now()) => localNowMs + offset,
    };
  }

  let snapshot: ControlPlaneSnapshot = buildSnapshot();

  function emit() {
    snapshot = buildSnapshot();
    for (const listener of [...listeners]) listener();
  }

  function clearExpiryTimer() {
    if (expiryTimer !== null) {
      cancelTimer(expiryTimer);
      expiryTimer = null;
    }
  }

  function scheduleLeaseExpiry() {
    clearExpiryTimer();
    let earliest = Infinity;
    for (const lease of state.fleet.leases) {
      if (lease.status === "active" && lease.expiresAtMs < earliest) earliest = lease.expiresAtMs;
    }
    if (!Number.isFinite(earliest)) return;
    const delayMs = Math.max(0, earliest - serverNow());
    expiryTimer = scheduleTimer(() => {
      expiryTimer = null;
      dispatch({ type: "fleet", action: { type: "fleet/tickExpiry", nowMs: serverNow() } });
    }, delayMs);
  }

  function closeStream(nextStatus: SocketStatus = "idle") {
    if (activeStream) {
      const stream = activeStream;
      activeStream = null;
      stream.handle.close();
    }
    if (socketStatus !== nextStatus) {
      socketStatus = nextStatus;
      emit();
    }
  }

  function canConnectSessionStream(): boolean {
    if (!hasPermission(state.iam.activeRole, "session:run")) return false;
    // In local dev mode, wait until bootstrap confirms the switched role; in non-local Access mode, server role is authoritative.
    return !capabilities.local || state.iam.activeRole === identity.role;
  }

  function handleStreamFrame(sessionId: string, frame: SessionStreamFrame) {
    if (frame.type === "session_snapshot") {
      if (frame.session.id === sessionId) {
        dispatch({ type: "console", action: { type: "console/upsertSession", session: frame.session } });
      }
      return;
    }
    if (frame.type === "cf_agent_state") {
      const session = state.console.sessions.find(({ id }) => id === sessionId);
      if (frame.runId && session?.run?.id !== frame.runId && activeStream?.handle.isOpen()) {
        activeStream.handle.send("sync");
      }
      return;
    }
    dispatch({
      type: "console",
      action: { type: "console/streamEvent", sessionId, runId: frame.runId, event: frame.event },
    });
  }

  function syncSessionStream(forceReconnect = false) {
    const sessionId = state.console.activeSessionId;
    if (!sessionId || !canConnectSessionStream()) {
      closeStream("idle");
      return;
    }
    const idKey = identityKeyOf(identity);
    if (!forceReconnect && activeStream && activeStream.sessionId === sessionId && activeStream.identityKey === idKey) {
      return;
    }
    if (activeStream) {
      const previous = activeStream;
      activeStream = null;
      previous.handle.close();
    }
    const entry: { sessionId: string; identityKey: string; handle: SessionStreamHandle } = {
      sessionId,
      identityKey: idKey,
      handle: {
        send: () => undefined,
        close: () => undefined,
        isOpen: () => false,
      },
    };
    activeStream = entry;
    entry.handle = transport.sessions.openStream(sessionId, {
      onStatus: (status) => {
        if (activeStream !== entry) return;
        if (socketStatus !== status) {
          socketStatus = status;
          emit();
        }
      },
      onFrame: (frame) => {
        if (activeStream !== entry) return;
        handleStreamFrame(sessionId, frame);
      },
    });
  }

  function dispatch(action: RootAppAction) {
    const previousLeases = state.fleet.leases;
    const previousSessionId = state.console.activeSessionId;
    const previousRole = state.iam.activeRole;
    const next = rootAppReducer(state, action);
    if (next === state) return;
    state = next;
    emit();
    if (state.fleet.leases !== previousLeases) scheduleLeaseExpiry();
    if (state.console.activeSessionId !== previousSessionId || state.iam.activeRole !== previousRole) {
      syncSessionStream();
    }
  }

  function setServerOffset(nextOffsetMs: number) {
    if (serverOffsetMs === nextOffsetMs) return;
    serverOffsetMs = nextOffsetMs;
    emit();
    scheduleLeaseExpiry();
  }

  function can(permission: Permission): boolean {
    return hasPermission(state.iam.activeRole, permission);
  }

  function isPending(op: PendingOp): boolean {
    return (pendingCounts.get(pendingOpKey(op)) ?? 0) > 0;
  }

  function notify(severity: AppNotice["severity"], message: string): string {
    noticeCounter += 1;
    const id = `notice-${noticeCounter}`;
    dispatch({ type: "root/enqueueNotice", notice: { id, kind: "toast", severity, message } });
    return id;
  }

  function dismissNotice(id: string) {
    dispatch({ type: "root/dismissNotice", id });
  }

  async function run<T>(op: PendingOp, task: () => Promise<T>): Promise<T | undefined> {
    const key = pendingOpKey(op);
    pendingCounts.set(key, (pendingCounts.get(key) ?? 0) + 1);
    emit();
    try {
      return await task();
    } catch (error) {
      notify("error", describeError(error).message);
      return undefined;
    } finally {
      const remaining = (pendingCounts.get(key) ?? 1) - 1;
      if (remaining <= 0) pendingCounts.delete(key);
      else pendingCounts.set(key, remaining);
      emit();
    }
  }

  function applyBootstrap(data: BootstrapPayload) {
    serverOffsetMs = data.serverTimeMs - now();
    capabilities = data.capabilities;
    const previousLeases = state.fleet.leases;
    state = rootAppReducer(state, { type: "bootstrap", state: toRootState(state, data) });
    emit();
    if (state.fleet.leases !== previousLeases || state.fleet.leases.length > 0) scheduleLeaseExpiry();
    syncSessionStream();
  }

  async function loadPostBootstrapCollections(expectedIdentityKey: string) {
    const canRunSessions = hasPermission(state.iam.activeRole, "session:run");
    const canReadTraces = hasPermission(state.iam.activeRole, "trace:read");
    const [titles, repairs] = await Promise.all([
      canRunSessions ? transport.sessions.list() : Promise.resolve<SessionSummary[]>([]),
      canReadTraces ? transport.traces.queryRepairs() : Promise.resolve(null),
    ]);
    if (identityKeyOf(identity) !== expectedIdentityKey) return;
    sessionTitles = titles;
    if (repairs !== null) {
      state = rootAppReducer(state, { type: "traces", action: { type: "traces/setRepairs", repairs } });
    }
    emit();
  }

  async function refresh(): Promise<void> {
    const idKey = identityKeyOf(identity);
    if (inflightRefresh?.identityKey === idKey) return inflightRefresh.task;
    const task = (async () => {
      await run({ kind: "refresh" }, async () => {
        const data = await transport.bootstrap();
        if (identityKeyOf(identity) !== idKey) return;
        applyBootstrap(data);
        await loadPostBootstrapCollections(idKey);
      });
    })();
    inflightRefresh = { identityKey: idKey, task };
    try {
      await task;
    } finally {
      if (inflightRefresh?.task === task) inflightRefresh = null;
    }
  }

  async function seed(): Promise<void> {
    const idKey = identityKeyOf(identity);
    await run({ kind: "seed" }, async () => {
      const data = await transport.seed(now());
      if (identityKeyOf(identity) !== idKey) return;
      applyBootstrap(data);
      await loadPostBootstrapCollections(idKey);
      notify("success", "Demo workspace fixture seeded");
    });
  }

  async function refreshFleet(): Promise<void> {
    await run({ kind: "fleet" }, async () => {
      const [nodes, requests, leases] = await Promise.all([
        transport.fleet.listNodes(),
        transport.fleet.listRequests(),
        transport.fleet.listLeases(),
      ]);
      dispatch({
        type: "fleet",
        action: { type: "fleet/sync", nodes, requests, leases: leases.map(stripLeaseToken), nowMs: serverNow() },
      });
    });
  }

  async function refreshProviders(): Promise<void> {
    const connections = await transport.providers.list();
    dispatch({ type: "providers", action: { type: "providers/syncConnections", connections } });
  }

  async function refreshTraces(): Promise<void> {
    await run({ kind: "traces" }, async () => {
      const [spans, repairs, audit] = await Promise.all([
        transport.traces.querySpans(),
        transport.traces.queryRepairs(),
        transport.traces.queryAudit(),
      ]);
      dispatch({ type: "traces", action: { type: "traces/ingest", spans } });
      dispatch({ type: "traces", action: { type: "traces/setRepairs", repairs } });
      const known = new Set(state.iam.auditLog.map(({ id }) => id));
      for (const entry of [...audit].reverse()) {
        if (!known.has(entry.id)) dispatch({ type: "iam", action: { type: "iam/appendAudit", entry } });
      }
    });
  }

  function navigate(route: AppRoute, refetch = true) {
    dispatch({ type: "root/navigate", route });
    if (!refetch) return;
    if (route === "fleet") void refreshFleet();
    if (route === "traces") void refreshTraces();
  }

  function setIdentity(next: Identity) {
    if (next.role === identity.role && next.actor === identity.actor) return;
    identity = next;
    deps.persistRole?.(next.role);
    emit();
    syncSessionStream();
    void refresh();
  }

  function setRole(role: Role) {
    setIdentity({ role, actor: actorForRole[role] });
  }

  // Fleet ----------------------------------------------------------------------------------------
  const requestLease = (input: LeaseRequestInput) =>
    run({ kind: "leaseRequest" }, async () => {
      const request = await transport.fleet.requestLease(input);
      dispatch({ type: "fleet", action: { type: "fleet/requestLease", request } });
      notify("info", `Lease requested for ${request.deviceId}`);
      return request;
    });

  async function applyApprovedLease(requestId: string, successMessage: (lease: PublicCapabilityLease) => string) {
    return run({ kind: "approveLease", requestId }, async () => {
      const lease = stripLeaseToken(await transport.fleet.approveLease(requestId));
      setServerOffset(lease.issuedAtMs - now());
      dispatch({ type: "fleet", action: { type: "fleet/approveLease", lease } });
      if (!state.fleet.leases.some(({ id }) => id === lease.id)) await refreshFleet();
      notify("success", successMessage(lease));
      return lease;
    });
  }

  async function applyDeniedLease(requestId: string, message: string) {
    await run({ kind: "denyLease", requestId }, async () => {
      const denied = await transport.fleet.denyLease(requestId);
      const exists = state.fleet.requests.some(({ request }) => request.id === requestId);
      if (exists) {
        dispatch({ type: "fleet", action: { type: "fleet/denyLease", requestId } });
      } else {
        dispatch({
          type: "fleet",
          action: { type: "fleet/sync", requests: [...state.fleet.requests, denied], nowMs: serverNow() },
        });
      }
      notify("info", message);
    });
  }

  const approveLease = (requestId: string) =>
    applyApprovedLease(requestId, (lease) => `Lease issued for ${lease.deviceId}`);

  const denyLease = (requestId: string) => applyDeniedLease(requestId, "Lease request denied");

  const revokeLease = async (leaseId: string): Promise<void> => {
    await run({ kind: "revokeLease", leaseId }, async () => {
      await transport.fleet.revokeLease(leaseId);
      dispatch({ type: "fleet", action: { type: "fleet/revokeLease", leaseId } });
      notify("info", "Lease revoked");
    });
  };

  const revokeAll = async (): Promise<void> => {
    await run({ kind: "revokeAll" }, async () => {
      const revoked = await transport.fleet.revokeAll();
      dispatch({ type: "fleet", action: { type: "fleet/revokeAll" } });
      notify("info", `Revoked ${revoked.length} active lease${revoked.length === 1 ? "" : "s"}`);
    });
  };

  const setGrants = async (deviceId: string, grants: DeviceGrantScope[]): Promise<void> => {
    dispatch({ type: "fleet", action: { type: "fleet/setGrants", deviceId, grants } });
    const saved = await run({ kind: "setGrants", deviceId }, () => transport.fleet.setGrants(deviceId, grants));
    if (saved === undefined) {
      await refreshFleet();
    } else if (saved !== null) {
      dispatch({ type: "fleet", action: { type: "fleet/upsertNode", node: saved } });
    }
  };

  // Providers ------------------------------------------------------------------------------------
  const connectProvider = async (providerId: OAuthProvider): Promise<void> => {
    await run({ kind: "oauth", providerId }, async () => {
      const started = await transport.providers.oauthStart(providerId);
      dispatch({ type: "providers", action: { type: "providers/oauthStart", providerId, state: started.state } });
      if (started.mode === "loopback") {
        pendingOAuth = {
          providerId,
          state: started.state,
          authorizationUrl: started.authorizationUrl,
          mode: started.mode,
          preview: parseOAuthPreview(started.authorizationUrl),
        };
        emit();
      } else {
        pendingOAuth = null;
        emit();
        redirect(started.authorizationUrl);
      }
    });
  };

  const completeOAuth = async (): Promise<void> => {
    const pending = pendingOAuth;
    if (!pending) return;
    await run({ kind: "oauth", providerId: pending.providerId }, async () => {
      try {
        const grant = await transport.providers.oauthLoopbackAuthorize(pending.authorizationUrl);
        const connection = await transport.providers.oauthCallback(pending.providerId, {
          code: grant.code,
          state: grant.state,
        });
        dispatch({ type: "providers", action: { type: "providers/oauthComplete", state: pending.state, connection } });
        await refreshProviders();
        notify("success", `${connection.providerId} connected with PKCE`);
      } catch (error) {
        dispatch({
          type: "providers",
          action: {
            type: "providers/oauthError",
            providerId: pending.providerId,
            state: pending.state,
            message: describeError(error).message,
          },
        });
        throw error;
      } finally {
        pendingOAuth = null;
        emit();
      }
    });
  };

  const cancelOAuth = () => {
    if (!pendingOAuth) return;
    const cancelled = pendingOAuth;
    pendingOAuth = null;
    dispatch({
      type: "providers",
      action: {
        type: "providers/oauthError",
        providerId: cancelled.providerId,
        state: cancelled.state,
        message: "Authorization cancelled",
      },
    });
    emit();
  };

  const testProvider = async (providerId: ProviderId): Promise<void> => {
    await run({ kind: "testProvider", providerId }, async () => {
      noticeCounter += 1;
      const requestId = `test-${noticeCounter}`;
      dispatch({ type: "providers", action: { type: "providers/testStart", providerId, requestId } });
      try {
        const result = await transport.providers.test(providerId);
        dispatch({
          type: "providers",
          action: { type: "providers/testResult", providerId, requestId, validatedAt: result.lastValidatedAt },
        });
      } catch (error) {
        dispatch({
          type: "providers",
          action: { type: "providers/testError", providerId, requestId, message: describeError(error).message },
        });
        throw error;
      }
    });
  };

  const disconnectProvider = async (providerId: OAuthProvider): Promise<void> => {
    await run({ kind: "disconnectProvider", providerId }, async () => {
      await transport.providers.oauthDisconnect(providerId);
      dispatch({ type: "providers", action: { type: "providers/disconnect", providerId } });
      await refreshProviders();
      notify("info", `${providerId} disconnected`);
    });
  };

  const updatePolicy = (patch: Partial<RoutingPolicy>) =>
    dispatch({ type: "providers", action: { type: "providers/updatePolicy", patch } });

  const resetPolicy = () => dispatch({ type: "providers", action: { type: "providers/resetPolicy" } });

  const savePolicy = async (): Promise<void> => {
    await run({ kind: "savePolicy" }, async () => {
      const saved = await transport.providers.saveRoutingPolicy(state.providers.routingPolicy);
      dispatch({ type: "providers", action: { type: "providers/updatePolicy", patch: saved } });
      dispatch({ type: "providers", action: { type: "providers/savePolicy" } });
      notify("success", "Routing policy saved");
    });
  };

  // Console --------------------------------------------------------------------------------------
  const switchSession = (sessionId: string) =>
    dispatch({ type: "console", action: { type: "console/switchSession", sessionId } });

  const newSession = (title: string) =>
    run({ kind: "newSession" }, async () => {
      const created = await transport.sessions.create(title);
      sessionTitles = [created, ...sessionTitles];
      emit();
      switchSession(created.id);
      return created;
    });

  const sendPrompt = (prompt: string): Promise<TurnResult | undefined> => {
    const sessionId = state.console.activeSessionId;
    if (!sessionId) return Promise.resolve(undefined);
    if (!activeStream?.handle.isOpen()) syncSessionStream(true);
    return run({ kind: "runTurn" }, async () => {
      const result = await transport.sessions.runTurn(sessionId, { prompt });
      const session = state.console.sessions.find(({ id }) => id === sessionId);
      // The turn request returns once the run pauses or finishes; reconcile if the socket missed its start.
      if (result.runId && session?.run?.id !== result.runId) {
        const snapshotSession = await transport.sessions.get(sessionId);
        dispatch({ type: "console", action: { type: "console/upsertSession", session: snapshotSession } });
      }
      return result;
    });
  };

  const approveGuardrail = (approvalId: string) =>
    applyApprovedLease(approvalId, () => "Approved. Executing the tool on the device");

  const denyGuardrail = (approvalId: string) => applyDeniedLease(approvalId, "Tool call denied");

  // Traces ---------------------------------------------------------------------------------------
  const setTraceFilter = (filter: TraceFilter) =>
    dispatch({ type: "traces", action: { type: "traces/setFilter", filter } });

  const selectSpan = (span: SpanKey | null) =>
    dispatch({ type: "traces", action: { type: "traces/selectSpan", span } });

  const setTraceTab = (tab: TracesTab) =>
    dispatch({ type: "traces", action: { type: "traces/setTab", tab } });

  const commands: ControlPlaneCommands = {
    refresh,
    seed,
    navigate,
    setIdentity,
    setRole,
    notify,
    dismissNotice,
    fleet: {
      refresh: refreshFleet,
      requestLease,
      approveLease,
      denyLease,
      revokeLease,
      revokeAll,
      setGrants,
    },
    providers: {
      refresh: refreshProviders,
      connect: connectProvider,
      completeOAuth,
      cancelOAuth,
      test: testProvider,
      disconnect: disconnectProvider,
      updatePolicy,
      resetPolicy,
      savePolicy,
    },
    console: {
      switchSession,
      newSession,
      sendPrompt,
      approveGuardrail,
      denyGuardrail,
    },
    traces: {
      refresh: refreshTraces,
      setFilter: setTraceFilter,
      selectSpan,
      setTab: setTraceTab,
    },
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isPending,
    can,
    commands,
    dispose: () => {
      clearExpiryTimer();
      closeStream("idle");
    },
  };
}
