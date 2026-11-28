import { createDefaultProviderConnections, DEFAULT_ROUTING_POLICY } from "../schemas/providers.js";
import type { ProviderConnection, ProviderId, RoutingPolicy } from "../schemas/providers.js";

interface ProviderOperation {
  id: string;
  type: "oauth" | "test";
}

interface ProviderState {
  connection: ProviderConnection;
  operation: ProviderOperation | null;
  testStatus: "idle" | "testing" | "ok" | "error";
  error: string | null;
}

export interface ProvidersState {
  entries: Readonly<Record<ProviderId, ProviderState>>;
  routingPolicy: RoutingPolicy;
  savedRoutingPolicy: RoutingPolicy;
  dirty: boolean;
}

export type ProvidersAction =
  | { type: "providers/syncConnections"; connections: readonly ProviderConnection[] }
  | { type: "providers/oauthStart"; providerId: ProviderId; state: string }
  | { type: "providers/oauthComplete"; state: string; connection: ProviderConnection }
  | { type: "providers/oauthError"; providerId: ProviderId; state: string; message: string }
  | { type: "providers/disconnect"; providerId: ProviderId }
  | { type: "providers/testStart"; providerId: ProviderId; requestId: string }
  | { type: "providers/testResult"; providerId: ProviderId; requestId: string; validatedAt: string }
  | { type: "providers/testError"; providerId: ProviderId; requestId: string; message: string }
  | { type: "providers/updatePolicy"; patch: Partial<RoutingPolicy> }
  | { type: "providers/savePolicy" }
  | { type: "providers/resetPolicy" };

function initialEntry(connection: ProviderConnection): ProviderState {
  return { connection, operation: null, testStatus: "idle", error: null };
}

const defaults = createDefaultProviderConnections();

export const initialProvidersState: ProvidersState = {
  entries: {
    codex: initialEntry(defaults.codex),
    gemini: initialEntry(defaults.gemini),
    workers_ai: initialEntry(defaults.workers_ai),
    local_node: initialEntry(defaults.local_node),
  },
  routingPolicy: DEFAULT_ROUTING_POLICY,
  savedRoutingPolicy: DEFAULT_ROUTING_POLICY,
  dirty: false,
};

function update(state: ProvidersState, id: ProviderId, entry: ProviderState): ProvidersState {
  return { ...state, entries: { ...state.entries, [id]: entry } };
}

export function providersReducer(state: ProvidersState, action: ProvidersAction): ProvidersState {
  switch (action.type) {
    case "providers/syncConnections": {
      const entries = { ...state.entries };
      for (const connection of action.connections) {
        const entry = entries[connection.providerId];
        if (entry.operation?.type === "oauth") continue;
        entries[connection.providerId] = { ...entry, connection };
      }
      return { ...state, entries };
    }
    case "providers/oauthStart": {
      const entry = state.entries[action.providerId];
      if (entry.connection.authMode !== "oauth_pkce") return state;
      return update(state, action.providerId, {
        ...entry, operation: { type: "oauth", id: action.state }, testStatus: "idle", error: null,
        connection: { ...entry.connection, status: "connecting" },
      });
    }
    case "providers/oauthComplete": {
      const { connection } = action;
      const entry = state.entries[connection.providerId];
      if (entry.operation?.type !== "oauth" || entry.operation.id !== action.state) return state;
      return update(state, connection.providerId, {
        ...entry, connection: { ...connection, status: "connected", authMode: "oauth_pkce" }, operation: null,
      });
    }
    case "providers/oauthError": {
      const entry = state.entries[action.providerId];
      if (entry.operation?.type !== "oauth" || entry.operation.id !== action.state) return state;
      return update(state, action.providerId, {
        ...entry, operation: null, error: action.message, connection: { ...entry.connection, status: "error" },
      });
    }
    case "providers/disconnect":
      return update(state, action.providerId, initialEntry({
        ...createDefaultProviderConnections()[action.providerId],
        authMode: state.entries[action.providerId].connection.authMode,
      }));
    case "providers/testStart": {
      const entry = state.entries[action.providerId];
      if (entry.connection.status !== "connected") return state;
      return update(state, action.providerId, {
        ...entry, operation: { type: "test", id: action.requestId }, testStatus: "testing", error: null,
      });
    }
    case "providers/testResult":
    case "providers/testError": {
      const entry = state.entries[action.providerId];
      if (entry.operation?.type !== "test" || entry.operation.id !== action.requestId) return state;
      if (action.type === "providers/testError") {
        return update(state, action.providerId, { ...entry, operation: null, testStatus: "error", error: action.message });
      }
      return update(state, action.providerId, {
        ...entry, operation: null, testStatus: "ok", connection: { ...entry.connection, lastValidatedAt: action.validatedAt },
      });
    }
    case "providers/updatePolicy": {
      const routingPolicy = { ...state.routingPolicy, ...action.patch };
      const keys = Object.keys(routingPolicy) as (keyof RoutingPolicy)[];
      return { ...state, routingPolicy, dirty: keys.some((key) => routingPolicy[key] !== state.savedRoutingPolicy[key]) };
    }
    case "providers/savePolicy":
      return { ...state, savedRoutingPolicy: state.routingPolicy, dirty: false };
    case "providers/resetPolicy":
      return { ...state, routingPolicy: state.savedRoutingPolicy, dirty: false };
  }
}
