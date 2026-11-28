import type { CapabilityLease, CapabilityLeaseRequest, DeviceHardwareState, DeviceNodeRecord } from "../schemas/device.js";
import type { DeviceGrantScope } from "../schemas/iam.js";

export interface FleetFilter {
  status: "all" | DeviceNodeRecord["status"];
  query: string;
}

export interface FleetLeaseRequest {
  request: CapabilityLeaseRequest;
  status: "pending" | "approved" | "denied";
}

export interface FleetState {
  nodes: readonly DeviceNodeRecord[];
  requests: readonly FleetLeaseRequest[];
  leases: readonly CapabilityLease[];
  selectedNodeId: string | null;
  filter: FleetFilter;
}

export type FleetAction =
  | { type: "fleet/replaceNodes"; nodes: readonly DeviceNodeRecord[] }
  | {
    type: "fleet/sync";
    nodes?: readonly DeviceNodeRecord[];
    leases?: readonly CapabilityLease[];
    requests?: readonly FleetLeaseRequest[];
    nowMs?: number;
  }
  | { type: "fleet/upsertNode"; node: DeviceNodeRecord }
  | { type: "fleet/heartbeat"; deviceId: string; timestampMs: number; hardware?: DeviceHardwareState }
  | { type: "fleet/offline"; deviceId: string; timestampMs: number }
  | { type: "fleet/setGrants"; deviceId: string; grants: readonly DeviceGrantScope[] }
  | { type: "fleet/requestLease"; request: CapabilityLeaseRequest }
  | { type: "fleet/approveLease"; lease: CapabilityLease }
  | { type: "fleet/denyLease"; requestId: string }
  | { type: "fleet/revokeLease"; leaseId: string }
  | { type: "fleet/revokeAll"; deviceId?: string }
  | { type: "fleet/tickExpiry"; nowMs: number }
  | { type: "fleet/selectNode"; deviceId: string | null }
  | { type: "fleet/setFilter"; filter: Partial<FleetFilter> };

export const initialFleetState: FleetState = {
  nodes: [], leases: [], requests: [], selectedNodeId: null, filter: { status: "all", query: "" },
};

function replaceNode(state: FleetState, id: string, update: (node: DeviceNodeRecord) => DeviceNodeRecord): FleetState {
  if (!state.nodes.some((node) => node.id === id)) return state;
  return { ...state, nodes: state.nodes.map((node) => node.id === id ? update(node) : node) };
}

function isCurrentNodeEvent(node: DeviceNodeRecord, timestampMs: number): boolean {
  return timestampMs >= (node.statusUpdatedAtMs ?? node.lastHeartbeatAtMs ?? 0);
}

function updateLeases(
  state: FleetState,
  matches: (lease: CapabilityLease) => boolean,
  status: "expired" | "revoked",
): FleetState {
  const leases = state.leases.map((lease) =>
    lease.status === "active" && matches(lease) ? { ...lease, status } : lease,
  );
  return { ...state, leases };
}

export function fleetReducer(state: FleetState, action: FleetAction): FleetState {
  switch (action.type) {
    case "fleet/replaceNodes":
      return {
        ...state, nodes: action.nodes,
        selectedNodeId: action.nodes.some((node) => node.id === state.selectedNodeId) ? state.selectedNodeId : null,
      };
    case "fleet/sync": {
      const nodes = action.nodes ?? state.nodes;
      const requests = action.requests ?? state.requests;
      const leases = action.leases ?? state.leases;
      const selectedNodeId = action.nodes !== undefined && !nodes.some((node) => node.id === state.selectedNodeId)
        ? null
        : state.selectedNodeId;
      const next: FleetState = { ...state, nodes, requests, leases, selectedNodeId };
      const { nowMs } = action;
      return nowMs !== undefined ? updateLeases(next, (lease) => lease.expiresAtMs <= nowMs, "expired") : next;
    }
    case "fleet/upsertNode":
      if (state.nodes.some((node) => node.id === action.node.id)) {
        return replaceNode(state, action.node.id, () => action.node);
      }
      return { ...state, nodes: [...state.nodes, action.node] };
    case "fleet/heartbeat":
      return replaceNode(state, action.deviceId, (node) => {
        if (!isCurrentNodeEvent(node, action.timestampMs)) return node;
        return {
          ...node, status: "online", lastHeartbeatAtMs: action.timestampMs,
          statusUpdatedAtMs: action.timestampMs, hardware: action.hardware ?? node.hardware,
        };
      });
    case "fleet/offline":
      return replaceNode(state, action.deviceId, (node) =>
        isCurrentNodeEvent(node, action.timestampMs)
          ? { ...node, status: "offline", statusUpdatedAtMs: action.timestampMs } : node,
      );
    case "fleet/setGrants": {
      const revised = replaceNode(state, action.deviceId, (node) => ({ ...node, grants: [...new Set(action.grants)] }));
      return updateLeases(revised, (lease) =>
        lease.deviceId === action.deviceId && lease.scopes.some((scope) => !action.grants.includes(scope)), "revoked",
      );
    }
    case "fleet/requestLease":
      if (!state.nodes.some((node) => node.id === action.request.deviceId)) return state;
      if (state.requests.some(({ request }) => request.id === action.request.id)) return state;
      return { ...state, requests: [...state.requests, { request: action.request, status: "pending" }] };
    case "fleet/approveLease": {
      const { lease } = action;
      const node = state.nodes.find(({ id }) => id === lease.deviceId);
      if (!node || lease.status !== "active" || state.leases.some(({ id }) => id === lease.id)) return state;
      if (
        lease.expiresAtMs <= lease.issuedAtMs ||
        !lease.scopes.length ||
        !lease.scopes.every((scope) => node.grants.includes(scope))
      ) return state;
      const pending = state.requests.find(({ request }) => request.id === lease.requestId);
      if (pending) {
        if (
          pending.status !== "pending" ||
          pending.request.deviceId !== lease.deviceId ||
          lease.issuedAtMs < pending.request.requestedAtMs ||
          lease.expiresAtMs - lease.issuedAtMs > pending.request.durationMs ||
          !lease.scopes.every((scope) => pending.request.scopes.includes(scope))
        ) return state;
      }
      return {
        ...state,
        leases: [...state.leases, lease],
        requests: pending
          ? state.requests.map((entry) => entry === pending ? { ...entry, status: "approved" } : entry)
          : state.requests,
      };
    }
    case "fleet/denyLease":
      return {
        ...state, requests: state.requests.map((entry) => entry.request.id === action.requestId && entry.status === "pending"
          ? { ...entry, status: "denied" } : entry),
      };
    case "fleet/revokeLease":
      return updateLeases(state, (lease) => lease.id === action.leaseId, "revoked");
    case "fleet/revokeAll":
      return updateLeases(state, (lease) => action.deviceId === undefined || lease.deviceId === action.deviceId, "revoked");
    case "fleet/tickExpiry":
      return updateLeases(state, (lease) => lease.expiresAtMs <= action.nowMs, "expired");
    case "fleet/selectNode":
      return { ...state, selectedNodeId: action.deviceId };
    case "fleet/setFilter":
      return { ...state, filter: { ...state.filter, ...action.filter } };
  }
}

export function selectFleetNodes(state: FleetState): DeviceNodeRecord[] {
  const query = state.filter.query.trim().toLowerCase();
  return state.nodes.filter((node) =>
    (state.filter.status === "all" || state.filter.status === node.status) &&
    `${node.name} ${node.id}`.toLowerCase().includes(query),
  );
}

export function selectActiveLeases(state: FleetState, nowMs: number, deviceId?: string): CapabilityLease[] {
  return state.leases.filter((lease) =>
    lease.status === "active" && lease.issuedAtMs <= nowMs && nowMs < lease.expiresAtMs &&
    (deviceId === undefined || lease.deviceId === deviceId),
  );
}
