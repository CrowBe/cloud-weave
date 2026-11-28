import { describe, expect, test } from "vitest";
import {
  evaluateMemberMutation, hasPermission, iamReducer,
  initialIamState, PermissionSchema, RoleSchema,
} from "../src/index.js";
import type { Permission, Role } from "../src/index.js";

const all = PermissionSchema.options;
const allowed: Record<Role, readonly Permission[]> = {
  owner: all,
  admin: all,
  operator: ["workspace:read", "device:register", "session:run", "trace:read"],
  viewer: ["workspace:read", "trace:read"],
};
const audit = { auditId: "audit", timestampMs: 123 };
const owner = { userId: "owner", role: "owner" as const };
const admin = { userId: "admin", role: "admin" as const };
const viewer = { userId: "viewer", role: "viewer" as const };

function login(userId: string) {
  return iamReducer(iamReducer(initialIamState, {
    type: "iam/replaceMembers", members: [owner, admin, viewer],
  }), { type: "iam/setActiveUser", userId });
}

describe("workspace IAM", () => {
  test.each([...RoleSchema.options, null])("evaluates every permission for %s", (role) => {
    for (const permission of all) {
      expect(hasPermission(role, permission)).toBe(role !== null && allowed[role].includes(permission));
    }
  });

  test("tracks the active role through membership refresh and logout", () => {
    const state = login("viewer");
    expect(state.activeRole).toBe("viewer");
    expect(iamReducer(state, { type: "iam/replaceMembers", members: [owner, admin] }).activeRole).toBeNull();
    const logout = iamReducer(state, { type: "iam/setActiveUser", userId: null });
    expect(logout).toMatchObject({ activeUserId: null, activeRole: null, lastPermissionCheck: null });
  });

  test("audits permission checks including anonymous denials and server events", () => {
    const check = { ...audit, type: "iam/checkPermission" as const, permission: "session:run" as const, targetId: "session" };
    const denied = iamReducer(initialIamState, check);
    expect(denied.lastPermissionCheck).toEqual({ permission: "session:run", allowed: false });
    expect(denied.auditLog).toEqual([
      { id: "audit", actorId: "anonymous", permission: "session:run", outcome: "denied", timestampMs: 123, targetId: "session" },
    ]);
    const permitted = iamReducer(login("admin"), check);
    const entry = { id: "remote", actorId: "owner", permission: "trace:read" as const, outcome: "allowed" as const, timestampMs: 124 };
    expect(iamReducer(permitted, { type: "iam/appendAudit", entry }).auditLog).toEqual([
      { id: "audit", actorId: "admin", permission: "session:run", outcome: "allowed", timestampMs: 123, targetId: "session" },
      entry,
    ]);
  });

  test("lets administrators edit members and updates their own effective role", () => {
    const state = login("admin");
    const promoted = iamReducer(state, { ...audit, type: "iam/upsertMember", member: { ...viewer, role: "operator" } });
    expect(promoted.members.find(({ userId }) => userId === viewer.userId)?.role).toBe("operator");
    expect(state.members).toContain(viewer);
    const removed = iamReducer(promoted, { ...audit, type: "iam/removeMember", userId: viewer.userId });
    expect(removed.members).toEqual([owner, admin]);
    const demoted = iamReducer(removed, { ...audit, type: "iam/upsertMember", member: { ...admin, role: "viewer" } });
    expect(demoted.activeRole).toBe("viewer");
    expect(iamReducer(demoted, { ...audit, type: "iam/removeMember", userId: owner.userId }).lastPermissionCheck?.allowed).toBe(false);
  });

  test("denies unauthorized edits, absent removals, and changes to the final owner", () => {
    const owned = login("owner");
    const cases = [
      [login("viewer"), { ...audit, type: "iam/upsertMember", member: admin }],
      [login("admin"), { ...audit, type: "iam/upsertMember", member: { ...viewer, role: "owner" } }],
      [login("admin"), { ...audit, type: "iam/upsertMember", member: { ...owner, displayName: "New name" } }],
      [login("admin"), { ...audit, type: "iam/removeMember", userId: owner.userId }],
      [owned, { ...audit, type: "iam/removeMember", userId: "absent" }],
      [owned, { ...audit, type: "iam/removeMember", userId: owner.userId }],
      [owned, { ...audit, type: "iam/upsertMember", member: { ...owner, role: "admin" } }],
    ] as const;
    for (const [state, action] of cases) {
      const next = iamReducer(state, action);
      expect(next.members).toBe(state.members);
      expect(next.lastPermissionCheck).toEqual({ permission: "iam:manage", allowed: false });
      expect(next.auditLog.at(-1)?.outcome).toBe("denied");
    }
  });

  test("lets an owner update owner metadata and delegate ownership", () => {
    const state = login("owner");
    const metadata = iamReducer(state, { ...audit, type: "iam/upsertMember", member: { ...owner, displayName: "Owner" } });
    expect(metadata.members.find(({ userId }) => userId === owner.userId)?.displayName).toBe("Owner");
    const promoted = iamReducer(metadata, { ...audit, type: "iam/upsertMember", member: { ...viewer, role: "owner" } });
    const departed = iamReducer(promoted, { ...audit, type: "iam/removeMember", userId: owner.userId });
    expect(departed.members).toEqual([admin, { ...viewer, role: "owner" }]);
    expect(departed.activeRole).toBeNull();
  });

  test("evaluates member mutations with protectedOwnerId and default audit metadata", () => {
    const secondOwner = { userId: "owner-2", role: "owner" as const };
    const members = [owner, secondOwner, admin, viewer];

    const anonymousDenied = evaluateMemberMutation({ id: null, role: null }, members, { kind: "remove", userId: viewer.userId });
    expect(anonymousDenied.allowed).toBe(false);
    expect(anonymousDenied.audit.actorId).toBe("anonymous");
    expect(anonymousDenied.audit.id.length).toBeGreaterThan(0);
    expect(anonymousDenied.reason).toMatch(/iam:manage/);

    const protectedRemove = evaluateMemberMutation(
      { id: secondOwner.userId, role: "owner" },
      members,
      { kind: "remove", userId: owner.userId },
      { protectedOwnerId: owner.userId, nowMs: 500 },
    );
    expect(protectedRemove.allowed).toBe(false);
    expect(protectedRemove.reason).toMatch(/protected workspace owner/);
    expect(protectedRemove.audit.timestampMs).toBe(500);
    expect(protectedRemove.members).toEqual(members);

    const protectedDemote = evaluateMemberMutation(
      { id: secondOwner.userId, role: "owner" },
      members,
      { kind: "upsert", member: { ...owner, role: "admin" } },
      { protectedOwnerId: owner.userId },
    );
    expect(protectedDemote.allowed).toBe(false);

    const protectedMetaUpdate = evaluateMemberMutation(
      { id: owner.userId, role: "owner" },
      members,
      { kind: "upsert", member: { ...owner, displayName: "Primary" } },
      { protectedOwnerId: owner.userId },
    );
    expect(protectedMetaUpdate.allowed).toBe(true);
    expect(protectedMetaUpdate.members.find((m) => m.userId === owner.userId)?.displayName).toBe("Primary");
  });
});
