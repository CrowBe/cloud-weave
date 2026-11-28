import { describe, expect, test } from "vitest";
import {
  applyConsoleStreamEvent, consoleReducer, createConsoleRun, fleetReducer, initialConsoleState,
  initialFleetState, initialProvidersState, initialRootAppState, initialTracesState, providersReducer,
  rootAppReducer, selectActiveLeases, selectActiveSession, selectActiveSpan, selectFilteredSpans,
  selectFleetNodes, selectOutputLines, selectTraceKpis, selectTraceRepairs, selectTraceWaterfall,
  selectTranscriptMessages, spanKey, tracesReducer,
} from "../src/index.js";
import type {
  AppNotice, CapabilityLease, CapabilityLeaseRequest, ConsoleAction, DeviceHardwareState, DeviceNodeRecord,
  FleetAction, FleetState, LintRepairEntry, LintRepairRecord, ProviderConnection, ProvidersAction,
  SessionMessage, SessionStreamEvent, ToolDescriptor, ToolInvokeRequest, TraceFilter, TraceSpan,
} from "../src/index.js";

const hardware: DeviceHardwareState = {
  os: "linux", arch: "x64", cpuCores: 8, ramTotalMb: 1024, ramFreeMb: 512, batteryPct: null,
  thermalState: "nominal", localClis: ["git"], localModels: [], gpus: [], desktopInputIdleMs: 10, autoSuspended: false,
};
const node: DeviceNodeRecord = {
  id: "node-1", name: "Studio", status: "offline", lastHeartbeatAtMs: null, hardware: null,
  grants: ["device:inference", "device:exec"],
};
const otherNode: DeviceNodeRecord = { ...node, id: "node-2", name: "Laptop", status: "online" };
const request: CapabilityLeaseRequest = {
  id: "request-1", deviceId: node.id, requestedBy: "operator", scopes: ["device:inference"],
  requestedAtMs: 10, durationMs: 20,
};
const lease: CapabilityLease = {
  id: "lease-1", deviceId: node.id, requestId: request.id, scopes: request.scopes,
  issuedAtMs: 12, expiresAtMs: 32, status: "active",
};

function fleet(...actions: FleetAction[]) {
  return actions.reduce(fleetReducer, initialFleetState);
}

const replaceNodes = { type: "fleet/replaceNodes", nodes: [node, otherNode] } as const;
const requestLease = { type: "fleet/requestLease", request } as const;
const approveLease = { type: "fleet/approveLease", lease } as const;

describe("fleet", () => {
  test("lists, upserts, selects, and syncs nodes and leases", () => {
    const selected = fleet(
      { type: "fleet/upsertNode", node },
      { type: "fleet/upsertNode", node: otherNode },
      { type: "fleet/upsertNode", node: { ...node, name: "Studio Desktop" } },
      { type: "fleet/selectNode", deviceId: node.id },
    );
    expect(selected.nodes.map(({ name }) => name)).toEqual(["Studio Desktop", "Laptop"]);
    expect(selected.selectedNodeId).toBe(node.id);
    expect(fleetReducer(selected, replaceNodes).selectedNodeId).toBe(node.id);
    const replaced = fleetReducer(selected, { type: "fleet/replaceNodes", nodes: [otherNode] });
    expect(replaced.selectedNodeId).toBeNull();
    expect(fleetReducer(selected, { type: "fleet/selectNode", deviceId: null }).selectedNodeId).toBeNull();
    expect(selectFleetNodes(selected)).toEqual(selected.nodes);
    const filtered = fleetReducer(selected, { type: "fleet/setFilter", filter: { status: "offline", query: " STUDIO " } });
    expect(selectFleetNodes(filtered)).toEqual([selected.nodes[0]]);
    expect(selectFleetNodes(fleetReducer(filtered, { type: "fleet/setFilter", filter: { query: "missing" } }))).toEqual([]);

    // Authoritative fleet/sync preserves UI filter, keeps/clears selection, and expires leases when nowMs is given
    const syncedPartial = fleetReducer(filtered, {
      type: "fleet/sync",
      leases: [lease],
      requests: [{ request, status: "approved" }],
    });
    expect(syncedPartial.filter).toEqual(filtered.filter);
    expect(syncedPartial.selectedNodeId).toBe(node.id);
    expect(syncedPartial.leases).toEqual([lease]);
    expect(syncedPartial.requests).toEqual([{ request, status: "approved" }]);

    const syncedNoArgs = fleetReducer(syncedPartial, { type: "fleet/sync", nowMs: 32 });
    expect(syncedNoArgs.leases[0]?.status).toBe("expired");
    expect(syncedNoArgs.selectedNodeId).toBe(node.id);

    const syncedKeepSelection = fleetReducer(syncedPartial, { type: "fleet/sync", nodes: [node, otherNode] });
    expect(syncedKeepSelection.selectedNodeId).toBe(node.id);

    const syncedDropSelection = fleetReducer(syncedPartial, { type: "fleet/sync", nodes: [otherNode] });
    expect(syncedDropSelection.selectedNodeId).toBeNull();
  });

  test("processes current heartbeats and offline events", () => {
    const start = fleet(replaceNodes);
    expect(fleetReducer(start, { type: "fleet/heartbeat", deviceId: "absent", timestampMs: 5 })).toBe(start);
    const online = fleetReducer(start, { type: "fleet/heartbeat", deviceId: node.id, timestampMs: 10, hardware });
    expect(online.nodes[0]).toMatchObject({ status: "online", hardware, lastHeartbeatAtMs: 10 });
    const later = fleetReducer(online, { type: "fleet/heartbeat", deviceId: node.id, timestampMs: 12 });
    expect(later.nodes[0]).toMatchObject({ status: "online", hardware, lastHeartbeatAtMs: 12 });
    expect(fleetReducer(later, { type: "fleet/heartbeat", deviceId: node.id, timestampMs: 11 }).nodes).toEqual(later.nodes);
    expect(fleetReducer(later, { type: "fleet/offline", deviceId: node.id, timestampMs: 11 }).nodes).toEqual(later.nodes);
    const offline = fleetReducer(later, { type: "fleet/offline", deviceId: node.id, timestampMs: 13 });
    expect(offline.nodes[0]).toMatchObject({ status: "offline", hardware, lastHeartbeatAtMs: 12, statusUpdatedAtMs: 13 });
    expect(fleetReducer(offline, { type: "fleet/heartbeat", deviceId: node.id, timestampMs: 12 }).nodes).toEqual(offline.nodes);
    expect(fleetReducer(offline, { type: "fleet/heartbeat", deviceId: node.id, timestampMs: 14 }).nodes[0]?.status).toBe("online");
    const prior = fleet({ type: "fleet/upsertNode", node: { ...node, lastHeartbeatAtMs: 12 } });
    expect(fleetReducer(prior, { type: "fleet/offline", deviceId: node.id, timestampMs: 11 }).nodes).toEqual(prior.nodes);
    expect(fleet(replaceNodes, { type: "fleet/offline", deviceId: node.id, timestampMs: 13 }).nodes[0]?.status).toBe("offline");
  });

  test("guards lease requests and approvals against invalid input while tolerating stale local requests cache", () => {
    const nodes = fleet(replaceNodes);
    expect(fleetReducer(nodes, { ...requestLease, request: { ...request, deviceId: "absent" } })).toBe(nodes);
    const pending = fleetReducer(nodes, requestLease);
    expect(fleetReducer(pending, requestLease)).toBe(pending);
    const denied = fleetReducer(pending, { type: "fleet/denyLease", requestId: request.id });
    expect(denied.requests[0]?.status).toBe("denied");
    expect(fleetReducer(denied, { type: "fleet/denyLease", requestId: request.id }).requests).toEqual(denied.requests);
    expect(fleetReducer(pending, { type: "fleet/denyLease", requestId: "absent" }).requests).toEqual(pending.requests);
    expect(fleetReducer(denied, approveLease)).toBe(denied);

    // Authoritative approval succeeds even when local requests cache does not yet contain the request
    const approvedStaleCache = fleetReducer(nodes, approveLease);
    expect(approvedStaleCache.leases).toEqual([lease]);
    expect(approvedStaleCache.requests).toEqual([]);

    const absent = fleetReducer(pending, { type: "fleet/replaceNodes", nodes: [] });
    expect(fleetReducer(absent, approveLease)).toBe(absent);
    const duplicate = { ...pending, leases: [lease] };
    expect(fleetReducer(duplicate, approveLease)).toBe(duplicate);
    const invalid: Partial<CapabilityLease>[] = [
      { deviceId: otherNode.id }, { status: "revoked" }, { issuedAtMs: 9 },
      { expiresAtMs: 12 }, { expiresAtMs: 33 }, { scopes: [] },
      { scopes: ["device:admin"] }, { scopes: ["device:exec"] },
    ];
    for (const patch of invalid) {
      expect(fleetReducer(pending, { ...approveLease, lease: { ...lease, ...patch } })).toBe(pending);
    }
    const second = fleetReducer(pending, { ...requestLease, request: { ...request, id: "request-2" } });
    const approved = fleetReducer(second, approveLease);
    expect(approved.requests.map(({ status }) => status)).toEqual(["approved", "pending"]);
    expect(approved.leases).toEqual([lease]);
  });

  test("expires and revokes leases individually, by device, and after losing grants", () => {
    const otherLease: CapabilityLease = { ...lease, id: "lease-2", deviceId: otherNode.id, expiresAtMs: 40 };
    const state: FleetState = { ...fleet(replaceNodes, requestLease, approveLease), leases: [lease, otherLease] };
    expect(selectActiveLeases(state, 11)).toEqual([]);
    expect(selectActiveLeases(state, 12)).toEqual([lease, otherLease]);
    expect(selectActiveLeases(state, 12, node.id)).toEqual([lease]);
    expect(selectActiveLeases(state, 32)).toEqual([otherLease]);
    const expired = fleetReducer(state, { type: "fleet/tickExpiry", nowMs: 32 });
    expect(expired.leases.map(({ status }) => status)).toEqual(["expired", "active"]);
    expect(selectActiveLeases(expired, 31)).toEqual([otherLease]);
    expect(fleetReducer(state, { type: "fleet/revokeLease", leaseId: otherLease.id }).leases.map(({ status }) => status)).toEqual(["active", "revoked"]);
    expect(fleetReducer(expired, { type: "fleet/revokeAll" }).leases.map(({ status }) => status)).toEqual(["expired", "revoked"]);
    expect(fleetReducer(state, { type: "fleet/revokeAll", deviceId: node.id }).leases.map(({ status }) => status)).toEqual(["revoked", "active"]);
    const retained = fleetReducer(state, { type: "fleet/setGrants", deviceId: node.id, grants: ["device:inference", "device:inference"] });
    expect(retained.nodes[0]?.grants).toEqual(["device:inference"]);
    expect(retained.leases).toEqual(state.leases);
    const revoked = fleetReducer(retained, { type: "fleet/setGrants", deviceId: node.id, grants: [] });
    expect(revoked.leases.map(({ status }) => status)).toEqual(["revoked", "active"]);
  });
});

const connection: ProviderConnection = {
  providerId: "codex", authMode: "oauth_pkce", status: "connected", accountLabel: "owner",
  scopes: ["openid"], lastValidatedAt: null, encryptedAtRest: true,
};
const oauthStart = { type: "providers/oauthStart", providerId: "codex", state: "oauth-1" } as const;
const oauthComplete = { type: "providers/oauthComplete", state: oauthStart.state, connection } as const;

function providers(...actions: ProvidersAction[]) {
  return actions.reduce(providersReducer, initialProvidersState);
}

describe("providers", () => {
  test("correlates OAuth responses and resets state on disconnect", () => {
    const initial = initialProvidersState;
    expect(providersReducer(initial, { ...oauthStart, providerId: "workers_ai" })).toBe(initial);
    expect(providersReducer(initial, oauthComplete)).toBe(initial);
    const connecting = providers(oauthStart);
    expect(connecting.entries.codex.connection.status).toBe("connecting");
    expect(providersReducer(connecting, { ...oauthComplete, state: "stale" })).toBe(connecting);
    const error = { type: "providers/oauthError", providerId: "codex", state: oauthStart.state, message: "Denied" } as const;
    expect(providersReducer(initial, error)).toBe(initial);
    expect(providersReducer(connecting, { ...error, state: "stale" })).toBe(connecting);
    expect(providersReducer(connecting, error).entries.codex).toMatchObject({ error: "Denied", operation: null, connection: { status: "error" } });
    const connected = providersReducer(connecting, oauthComplete);
    expect(connected.entries.codex.connection).toEqual(connection);
    const disconnected = providersReducer(connected, { type: "providers/disconnect", providerId: "codex" });
    expect(disconnected.entries.codex).toEqual(initial.entries.codex);
    expect(providersReducer(disconnected, oauthComplete)).toBe(disconnected);
  });

  test("validates and tracks connection tests", () => {
    const testStart = { type: "providers/testStart", providerId: "codex", requestId: "test-1" } as const;
    const result = { type: "providers/testResult", providerId: "codex", requestId: "test-1", validatedAt: "2026-11-27T00:00:00Z" } as const;
    expect(providersReducer(initialProvidersState, testStart)).toBe(initialProvidersState);
    const connected = providers(oauthStart, oauthComplete);
    expect(providersReducer(connected, result)).toBe(connected);
    const running = providersReducer(connected, testStart);
    expect(running.entries.codex.testStatus).toBe("testing");
    expect(providersReducer(running, { ...result, requestId: "stale" })).toBe(running);
    expect(providersReducer(running, result).entries.codex).toMatchObject({
      testStatus: "ok", connection: { lastValidatedAt: result.validatedAt },
    });
    expect(providersReducer(running, {
      type: "providers/testError", providerId: "codex", requestId: "test-1", message: "Offline",
    }).entries.codex).toMatchObject({ testStatus: "error", error: "Offline", operation: null });
  });

  test("tracks policy differences, save, reset, and syncs connections while preserving local state", () => {
    const change = { type: "providers/updatePolicy", patch: { mode: "latency_first" } } as const;
    const changed = providers(change);
    expect(changed.dirty).toBe(true);
    expect(providersReducer(changed, { type: "providers/updatePolicy", patch: { mode: "balanced" } }).dirty).toBe(false);
    const saved = providersReducer(changed, { type: "providers/savePolicy" });
    expect(saved.dirty).toBe(false);
    expect(saved.savedRoutingPolicy.mode).toBe("latency_first");
    const edited = providersReducer(saved, { type: "providers/updatePolicy", patch: { allowLocalGpu: false } });
    expect(edited.dirty).toBe(true);
    expect(providersReducer(edited, { type: "providers/resetPolicy" })).toEqual(saved);

    // syncConnections preserves dirty policy, testStatus, and active OAuth flow
    const withStates = providers(
      oauthStart,
      oauthComplete,
      { type: "providers/testStart", providerId: "codex", requestId: "t1" },
      { type: "providers/testResult", providerId: "codex", requestId: "t1", validatedAt: "2026-11-27T00:00:00Z" },
      { type: "providers/oauthStart", providerId: "gemini", state: "g-oauth" },
      change,
    );
    const synced = providersReducer(withStates, {
      type: "providers/syncConnections",
      connections: [
        { ...connection, accountLabel: "updated-owner" },
        { ...initialProvidersState.entries.gemini.connection, status: "disconnected" },
        { ...initialProvidersState.entries.workers_ai.connection, status: "connected" },
      ],
    });
    expect(synced.entries.codex.connection.accountLabel).toBe("updated-owner");
    expect(synced.entries.codex.testStatus).toBe("ok");
    expect(synced.entries.gemini.connection.status).toBe("connecting");
    expect(synced.entries.gemini.operation).toEqual({ type: "oauth", id: "g-oauth" });
    expect(synced.entries.workers_ai.connection.status).toBe("connected");
    expect(synced.dirty).toBe(true);
    expect(synced.routingPolicy.mode).toBe("latency_first");
  });
});

const message: SessionMessage = { id: "user-1", role: "user", content: "Hello", createdAtMs: 10 };
const invocation: ToolInvokeRequest = { invocationId: "invoke-1", toolName: "repo.list", arguments: {} };
const tool: ToolDescriptor = { name: "repo.list", description: "List files", source: "edge", inputSchema: {}, riskLevel: "low" };
const repair: LintRepairRecord = { id: "repair-1", toolName: "repo.list", path: "/limit", reason: "Coercion", before: "2", after: 2 };
const sessionId = "session-1";
const runId = "run-1";
const open = { type: "console/switchSession", sessionId } as const;
const submit = { type: "console/submitPrompt", sessionId, runId, message } as const;
function streamEvent(event: SessionStreamEvent): Extract<ConsoleAction, { type: "console/streamEvent" }> {
  return { type: "console/streamEvent", sessionId, runId, event };
}

function consoleState(...actions: ConsoleAction[]) {
  return actions.reduce(consoleReducer, initialConsoleState);
}

describe("console", () => {
  test("switches, upserts sessions and rejects invalid, duplicated or overlapping prompts", () => {
    expect(selectActiveSession(initialConsoleState)).toBeNull();
    expect(consoleReducer(initialConsoleState, submit)).toBe(initialConsoleState);
    const opened = consoleState(open);
    expect(consoleReducer(opened, open).sessions).toBe(opened.sessions);

    // Upsert inserts new session and updates existing session while preserving activeSessionId
    const inserted = consoleReducer(opened, {
      type: "console/upsertSession",
      session: { id: "session-2", messages: [message], run: null },
    });
    expect(inserted.activeSessionId).toBe(sessionId);
    expect(inserted.sessions).toHaveLength(2);
    const updatedSession = consoleReducer(inserted, {
      type: "console/upsertSession",
      session: { id: sessionId, messages: [message], run: createConsoleRun("run-hydrated") },
    });
    expect(updatedSession.activeSessionId).toBe(sessionId);
    expect(updatedSession.sessions[0]?.run?.id).toBe("run-hydrated");
    expect(updatedSession.sessions[1]?.id).toBe("session-2");

    expect(consoleReducer(opened, { ...submit, message: { ...message, role: "assistant" } })).toBe(opened);
    expect(consoleReducer(opened, { ...submit, message: { ...message, content: " " } })).toBe(opened);
    const running = consoleReducer(opened, submit);
    expect(consoleReducer(running, { ...submit, runId: "run-2" })).toBe(running);
    const finished = consoleReducer(running, streamEvent({ type: "done" }));
    expect(selectActiveSession(finished)?.messages).toEqual([message]);
    expect(consoleReducer(finished, { ...submit, message: { ...message, id: "new" } })).toBe(finished);
    expect(consoleReducer(finished, { ...submit, runId: "run-2" })).toBe(finished);
    const background = consoleReducer(finished, { type: "console/switchSession", sessionId: "other" });
    const changed = consoleReducer(background, { ...submit, runId: "run-2", message: { ...message, id: "new" } });
    expect(changed.sessions[1]).toBe(background.sessions[1]);
    const updated = consoleReducer(changed, { ...streamEvent({ type: "thought_delta", delta: "thinking" }), runId: "run-2" });
    expect(updated.sessions[0]?.run?.thought).toBe("thinking");
    expect(updated.sessions[1]).toBe(changed.sessions[1]);
  });

  test("accumulates streaming content, metadata, tool data, outputs, approvals, and transcript selection", () => {
    const decision = { provider: "workers_ai", model: "test", reason: "Available" } as const;
    const scores = [{ nodeId: "node-1", totalScore: 1, factors: { idle: 1 } }];
    const results = [{ tool, score: 0.5 }];
    const result = { invocationId: invocation.invocationId, status: "ok", output: "listed" } as const;
    const approval = { type: "guardrail_approval_required", approvalId: "approve", invocation, riskLevel: "high" } as const;
    const streaming = consoleState(open, submit);
    const run = selectActiveSession(streaming)?.run;
    if (!run) throw new Error("Expected a streaming run");
    expect(selectOutputLines(run, "terminal")).toEqual([]);
    const partial = [
      { type: "thought_delta", delta: "plan" }, { type: "thought_delta", delta: "ning" },
      { type: "text_delta", delta: "All " }, { type: "text_delta", delta: "done" },
      { type: "routing_badge", decision }, { type: "node_schedule", scores },
      { type: "pinned_tools", tools: [tool] }, { type: "tool_search", results },
      { type: "tool_invoke", request: invocation }, { type: "tool_result", result }, { type: "lint_repair", repair },
      { type: "terminal_output_chunk", chunk: "first\r" }, { type: "terminal_output_chunk", chunk: "\nsecond" },
      { type: "browser_output_chunk", chunk: "loaded" }, approval, { ...approval, approvalId: "deny" },
    ] satisfies SessionStreamEvent[];
    const pending = partial.map(streamEvent).reduce(consoleReducer, streaming);
    expect(consoleReducer(pending, streamEvent(approval))).toBe(pending);
    const resolved = [
      { type: "guardrail_approval_resolved", approvalId: "approve", approved: true },
      { type: "guardrail_approval_resolved", approvalId: "deny", approved: false },
      { type: "guardrail_approval_resolved", approvalId: "approve", approved: false },
      { type: "done" },
    ] satisfies SessionStreamEvent[];
    const done = resolved.map(streamEvent).reduce(consoleReducer, pending);
    const session = selectActiveSession(done);
    expect(session?.run).toMatchObject({
      status: "done", thought: "planning", text: "All done", routing: decision, nodeScores: scores,
      pinnedTools: [tool], toolHits: results, invocations: [invocation], results: [result], repairs: [repair],
      approvals: [{ status: "approved" }, { status: "denied" }],
    });
    expect(session?.messages).toEqual([message, { id: "run-1:assistant", role: "assistant", content: "All done", createdAtMs: 10 }]);
    if (!session?.run) throw new Error("Expected a completed run");
    expect(selectOutputLines(session.run, "terminal")).toEqual(["first", "second"]);
    expect(selectOutputLines(session.run, "browser")).toEqual(["loaded"]);

    // selectTranscriptMessages excludes the live/latest run's own assistant/tool output
    expect(selectTranscriptMessages(session)).toEqual([message]);
    expect(selectTranscriptMessages({ id: session.id, messages: session.messages, run: null })).toEqual(session.messages);
    const assistantOnly: SessionMessage = { id: "welcome", role: "assistant", content: "Ready", createdAtMs: 1 };
    expect(selectTranscriptMessages({
      id: session.id, messages: [assistantOnly], run: applyConsoleStreamEvent(createConsoleRun("r1"), { type: "text_delta", delta: "hi" }),
    })).toEqual([assistantOnly]);
  });

  test("ignores stale events, tracks errors and cancellation, and completes hydrated runs", () => {
    const done = streamEvent({ type: "done" });
    expect(consoleReducer(initialConsoleState, done)).toBe(initialConsoleState);
    const opened = consoleState(open);
    expect(consoleReducer(opened, done)).toBe(opened);
    const running = consoleState(open, submit);
    expect(consoleReducer(running, { ...done, runId: "stale" })).toBe(running);
    const error = consoleReducer(running, streamEvent({ type: "error", message: "Network" }));
    expect(selectActiveSession(error)?.run).toMatchObject({ status: "error", error: "Network" });
    const cancelled = consoleReducer(running, { type: "console/cancel", sessionId, runId });
    expect(selectActiveSession(cancelled)?.run?.status).toBe("cancelled");
    expect(consoleReducer(cancelled, done)).toBe(cancelled);
    const partial = consoleReducer(running, streamEvent({ type: "text_delta", delta: "Recovered" }));
    const hydrated = { ...partial, sessions: partial.sessions.map((session) => ({ ...session, messages: [] })) };
    expect(selectActiveSession(consoleReducer(hydrated, done))?.messages).toEqual([
      { id: "run-1:assistant", role: "assistant", content: "Recovered", createdAtMs: 0 },
    ]);
  });
});

const span: TraceSpan = {
  traceId: "trace", spanId: "first", name: "Inference", kind: "server", service: "controller", status: "ok",
  startTimeMs: 10, endTimeMs: 20, durationMs: 10, nodeId: node.id, provider: "workers_ai", model: "model",
  tokensIn: 2, tokensOut: 3, attributes: {}, lintRepairs: [],
};
const otherSpan: TraceSpan = {
  traceId: "other", spanId: "first", name: "Output", kind: "internal", service: "harness", status: "error",
  startTimeMs: 50, endTimeMs: 70, durationMs: 20, attributes: {}, lintRepairs: [repair],
};

describe("traces", () => {
  test("upserts spans by trace and span ID, stores standalone repairs, and controls drawer and tabs", () => {
    const empty = initialTracesState;
    expect(selectActiveSpan(empty)).toBeNull();
    expect(spanKey(span)).toBe(JSON.stringify(["trace", "first"]));
    const ingested = tracesReducer(empty, { type: "traces/ingest", spans: [span, otherSpan] });
    const standalone: LintRepairEntry = { traceId: "standalone-trace", repair: { ...repair, id: "repair-2" } };
    const withRepairs = tracesReducer(ingested, { type: "traces/setRepairs", repairs: [standalone] });
    expect(withRepairs.standaloneRepairs).toEqual([standalone]);
    const selected = tracesReducer(withRepairs, { type: "traces/selectSpan", span: { traceId: span.traceId, spanId: span.spanId } });
    const updated = tracesReducer(selected, { type: "traces/ingest", spans: [{ ...span, name: "Updated" }] });
    expect(updated.spans).toHaveLength(2);
    expect(selectActiveSpan(updated)?.name).toBe("Updated");
    expect(selectActiveSpan(tracesReducer(updated, { type: "traces/selectSpan", span: { traceId: "missing", spanId: "first" } }))).toBeNull();
    expect(selectActiveSpan(tracesReducer(updated, { type: "traces/selectSpan", span: null }))).toBeNull();
    expect(tracesReducer(selected, { type: "traces/setTab", tab: "repairs" }).tab).toBe("repairs");
    expect(tracesReducer(selected, { type: "traces/setTab", tab: "audit" }).tab).toBe("audit");
    expect(tracesReducer(selected, { type: "traces/clear" })).toEqual(empty);
  });

  test("composes all trace filters including repairedOnly and time window boundaries", () => {
    const state = tracesReducer(initialTracesState, { type: "traces/ingest", spans: [span, otherSpan] });
    const cases: [TraceFilter, TraceSpan[]][] = [
      [{}, [span, otherSpan]], [{ traceId: span.traceId }, [span]], [{ service: span.service }, [span]],
      [{ status: span.status }, [span]], [{ nodeId: node.id }, [span]], [{ provider: span.provider }, [span]],
      [{ model: span.model }, [span]], [{ fromMs: span.endTimeMs, toMs: span.endTimeMs }, [span]],
      [{ fromMs: 21 }, [otherSpan]], [{ toMs: 9 }, []], [{ query: " INFerence " }, [span]],
      [{ query: " HARNESS " }, [otherSpan]], [{ query: " 	 " }, [span, otherSpan]],
      [{ query: "missing" }, []], [{ query: "first", status: "error", provider: "workers_ai" }, []],
      [{ repairedOnly: true }, [otherSpan]], [{ repairedOnly: false }, [span, otherSpan]],
      [{ traceId: span.traceId, service: span.service, nodeId: span.nodeId, status: span.status, provider: span.provider, model: span.model, query: "trace" }, [span]],
    ];
    for (const [filter, expected] of cases) {
      expect(selectFilteredSpans(tracesReducer(state, { type: "traces/setFilter", filter }))).toEqual(expected);
    }
  });

  test("computes filtered tokens, nearest-rank p95, repairs, and error rate", () => {
    expect(selectTraceKpis(initialTracesState)).toEqual({ totalTokens: 0, p95LatencyMs: 0, repairCount: 0, errorRate: 0 });
    const state = tracesReducer(initialTracesState, { type: "traces/ingest", spans: [otherSpan, span] });
    expect(selectTraceKpis(state)).toEqual({ totalTokens: 5, p95LatencyMs: 20, repairCount: 1, errorRate: 0.5 });
    expect(selectTraceKpis({ ...state, filter: { status: "ok" } })).toEqual({ totalTokens: 5, p95LatencyMs: 10, repairCount: 0, errorRate: 0 });
    const samples = Array.from({ length: 20 }, (_, durationMs) =>
      ({ ...span, spanId: String(durationMs), startTimeMs: 0, endTimeMs: durationMs, durationMs }));
    expect(selectTraceKpis({ ...state, spans: samples.reverse() }).p95LatencyMs).toBe(18);
  });

  test("builds parent-first trace waterfalls with cycle avoidance and combines trace repairs", () => {
    const rootSpan: TraceSpan = { ...span, traceId: "t1", spanId: "root", name: "root", startTimeMs: 100, endTimeMs: 200, durationMs: 100 };
    const childB: TraceSpan = { ...span, traceId: "t1", spanId: "b", parentSpanId: "root", name: "b", startTimeMs: 110, endTimeMs: 130, durationMs: 20 };
    const childA: TraceSpan = { ...span, traceId: "t1", spanId: "a", parentSpanId: "root", name: "a", startTimeMs: 110, endTimeMs: 120, durationMs: 10 };
    const selfLoop: TraceSpan = { ...span, traceId: "t1", spanId: "self", parentSpanId: "self", name: "self", startTimeMs: 150, endTimeMs: 150, durationMs: 0 };
    const cyc1: TraceSpan = { ...span, traceId: "t2", spanId: "c1", parentSpanId: "c2", name: "c1", startTimeMs: 300, endTimeMs: 340, durationMs: 40 };
    const cyc2: TraceSpan = { ...span, traceId: "t2", spanId: "c2", parentSpanId: "c1", name: "c2", startTimeMs: 320, endTimeMs: 350, durationMs: 30 };

    const rows = selectTraceWaterfall([childB, rootSpan, childA, selfLoop, cyc2, cyc1]);
    // t2 starts later (320) than t1 (150), so t2 appears first; cycle c1 <-> c2 is broken cleanly without dropping spans
    expect(rows.map((r) => [r.span.spanId, r.depth])).toEqual([
      ["c1", 0],
      ["c2", 1],
      ["root", 0],
      ["a", 1],
      ["b", 1],
      ["self", 0],
    ]);
    expect(rows[2]).toMatchObject({ offsetPct: 0, widthPct: 100 });
    expect(rows[3]).toMatchObject({ offsetPct: 10, widthPct: 10 });
    expect(rows[5]).toMatchObject({ offsetPct: 50, widthPct: 1.5 });

    // selectTraceRepairs merges span repairs + standalone repairs and deduplicates by repair id
    const duplicateFromStandalone: LintRepairEntry = { traceId: otherSpan.traceId, spanId: otherSpan.spanId, repair };
    const standaloneOnly: LintRepairEntry = { traceId: "t-solo", repair: { ...repair, id: "repair-2" } };
    expect(selectTraceRepairs([span, otherSpan])).toEqual([
      { traceId: otherSpan.traceId, spanId: otherSpan.spanId, repair },
    ]);
    expect(selectTraceRepairs([span, otherSpan], [duplicateFromStandalone, standaloneOnly, standaloneOnly])).toEqual([
      { traceId: otherSpan.traceId, spanId: otherSpan.spanId, repair },
      standaloneOnly,
    ]);
  });
});

describe("root", () => {
  test("hydrates app state and delegates substate actions", () => {
    const root = rootAppReducer(initialRootAppState, { type: "bootstrap", state: { activeRoute: "console", fleet: fleet(replaceNodes) } });
    expect(root).toMatchObject({ activeRoute: "console", bootstrapped: true, fleet: { nodes: [node, otherNode] } });
    const withIam = rootAppReducer(root, { type: "iam", action: { type: "iam/setActiveUser", userId: "viewer" } });
    expect(withIam.iam.activeUserId).toBe("viewer");
    expect(withIam.fleet).toBe(root.fleet);
    expect(rootAppReducer(root, { type: "fleet", action: { type: "fleet/selectNode", deviceId: node.id } }).fleet.selectedNodeId).toBe(node.id);
    expect(rootAppReducer(root, { type: "providers", action: oauthStart }).providers.entries.codex.connection.status).toBe("connecting");
    expect(rootAppReducer(root, { type: "console", action: open }).console.activeSessionId).toBe(sessionId);
    expect(rootAppReducer(root, { type: "traces", action: { type: "traces/setTab", tab: "audit" } }).traces.tab).toBe("audit");
  });

  test("controls navigation and upserts and dismisses notices", () => {
    const notice: AppNotice = { id: "1", kind: "toast", severity: "info", message: "Started" };
    const banner: AppNotice = { id: "2", kind: "banner", severity: "warning", message: "Offline" };
    const updated: AppNotice = { ...notice, severity: "success", message: "Ready" };
    const expanded = rootAppReducer(initialRootAppState, { type: "root/setMobileDrawer", open: true });
    expect(expanded.mobileDrawerOpen).toBe(true);
    const navigated = rootAppReducer(expanded, { type: "root/navigate", route: "providers" });
    expect(navigated).toMatchObject({ activeRoute: "providers", mobileDrawerOpen: false });
    const queued = [notice, banner, updated].reduce(
      (state, entry) => rootAppReducer(state, { type: "root/enqueueNotice", notice: entry }), navigated,
    );
    expect(queued.notices).toEqual([updated, banner]);
    expect(rootAppReducer(queued, { type: "root/dismissNotice", id: notice.id }).notices).toEqual([banner]);
  });
});
