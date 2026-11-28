import { PermissionSchema } from "../schemas/iam.js";
import type { IamAuditLog, Permission, Role, WorkspaceMember } from "../schemas/iam.js";

const permissions: Record<Role, ReadonlySet<Permission>> = {
  owner: new Set(PermissionSchema.options),
  admin: new Set(PermissionSchema.options),
  operator: new Set(["workspace:read", "device:register", "session:run", "trace:read"]),
  viewer: new Set(["workspace:read", "trace:read"]),
};

export function hasPermission(role: Role | null, permission: Permission): boolean {
  return role !== null && permissions[role].has(permission);
}

export interface MemberMutationActor {
  id: string | null;
  role: Role | null;
}

export type MemberMutation =
  | { kind: "upsert"; member: WorkspaceMember }
  | { kind: "remove"; userId: string };

export interface EvaluateMemberMutationOptions {
  protectedOwnerId?: string;
  nowMs?: number;
  auditId?: string;
}

export interface MemberMutationResult {
  allowed: boolean;
  members: WorkspaceMember[];
  audit: IamAuditLog;
  reason?: string;
}

export function evaluateMemberMutation(
  actor: MemberMutationActor,
  members: readonly WorkspaceMember[],
  mutation: MemberMutation,
  options: EvaluateMemberMutationOptions = {},
): MemberMutationResult {
  const targetId = mutation.kind === "upsert" ? mutation.member.userId : mutation.userId;
  const current = members.find((member) => member.userId === targetId);
  const next = mutation.kind === "upsert" ? mutation.member : undefined;

  let reason: string | undefined;
  if (!hasPermission(actor.role, "iam:manage")) {
    reason = "Actor lacks iam:manage permission";
  } else if ((current?.role === "owner" || next?.role === "owner") && actor.role !== "owner") {
    reason = "Only an owner can modify owner memberships";
  } else if (options.protectedOwnerId !== undefined && targetId === options.protectedOwnerId && next?.role !== "owner") {
    reason = "Cannot demote or remove the protected workspace owner";
  } else if (mutation.kind === "remove" && !current) {
    reason = "Target member does not exist";
  } else if (
    current?.role === "owner" &&
    next?.role !== "owner" &&
    !members.some((member) => member.userId !== targetId && member.role === "owner")
  ) {
    reason = "Cannot demote or remove the last workspace owner";
  }

  const allowed = reason === undefined;
  const audit: IamAuditLog = {
    id: options.auditId ?? crypto.randomUUID(),
    actorId: actor.id ?? "anonymous",
    permission: "iam:manage",
    outcome: allowed ? "allowed" : "denied",
    timestampMs: options.nowMs ?? Date.now(),
    targetId,
    ...(reason ? { detail: reason } : {}),
  };

  if (!allowed) {
    return { allowed: false, members: [...members], audit, reason };
  }

  const updated = members.filter((member) => member.userId !== targetId);
  if (next) updated.push(next);
  return { allowed: true, members: updated, audit };
}

export interface IamState {
  activeUserId: string | null;
  activeRole: Role | null;
  members: readonly WorkspaceMember[];
  auditLog: readonly IamAuditLog[];
  lastPermissionCheck: { permission: Permission; allowed: boolean } | null;
}

interface AuditInput {
  auditId: string;
  timestampMs: number;
}

export type IamAction =
  | { type: "iam/setActiveUser"; userId: string | null }
  | { type: "iam/replaceMembers"; members: readonly WorkspaceMember[] }
  | { type: "iam/appendAudit"; entry: IamAuditLog }
  | ({ type: "iam/checkPermission"; permission: Permission; targetId?: string } & AuditInput)
  | ({ type: "iam/upsertMember"; member: WorkspaceMember } & AuditInput)
  | ({ type: "iam/removeMember"; userId: string } & AuditInput);

export const initialIamState: IamState = {
  activeUserId: null, activeRole: null, members: [], auditLog: [], lastPermissionCheck: null,
};

function withMembers(state: IamState, members: readonly WorkspaceMember[]): IamState {
  return {
    ...state, members,
    activeRole: members.find((member) => member.userId === state.activeUserId)?.role ?? null,
    lastPermissionCheck: null,
  };
}

function recordCheck(state: IamState, action: AuditInput, permission: Permission, allowed: boolean, targetId?: string): IamState {
  const entry: IamAuditLog = {
    id: action.auditId, actorId: state.activeUserId ?? "anonymous", permission,
    outcome: allowed ? "allowed" : "denied", timestampMs: action.timestampMs, targetId,
  };
  return { ...state, lastPermissionCheck: { permission, allowed }, auditLog: [...state.auditLog, entry] };
}

export function iamReducer(state: IamState, action: IamAction): IamState {
  switch (action.type) {
    case "iam/setActiveUser":
      return withMembers({ ...state, activeUserId: action.userId }, state.members);
    case "iam/replaceMembers":
      return withMembers(state, action.members);
    case "iam/appendAudit":
      return { ...state, auditLog: [...state.auditLog, action.entry] };
    case "iam/checkPermission":
      return recordCheck(state, action, action.permission, hasPermission(state.activeRole, action.permission), action.targetId);
    case "iam/upsertMember":
    case "iam/removeMember": {
      const result = evaluateMemberMutation(
        { id: state.activeUserId, role: state.activeRole },
        state.members,
        action.type === "iam/upsertMember"
          ? { kind: "upsert", member: action.member }
          : { kind: "remove", userId: action.userId },
        { auditId: action.auditId, nowMs: action.timestampMs },
      );
      const audited: IamState = {
        ...state,
        lastPermissionCheck: { permission: "iam:manage", allowed: result.allowed },
        auditLog: [...state.auditLog, result.audit],
      };
      if (!result.allowed) return audited;
      return { ...withMembers(audited, result.members), lastPermissionCheck: audited.lastPermissionCheck };
    }
  }
}
