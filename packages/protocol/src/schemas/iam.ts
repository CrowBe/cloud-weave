import { z } from "zod";

export const RoleSchema = z.enum(["owner", "admin", "operator", "viewer"]);
export const PermissionSchema = z.enum([
  "workspace:read", "fleet:approve_lease", "fleet:revoke_lease", "device:register",
  "provider:configure", "session:run", "trace:read", "iam:manage",
]);
export const DeviceGrantScopeSchema = z.enum(["device:inference", "device:exec", "device:admin"]);

export const WorkspaceMemberSchema = z.object({
  userId: z.string().min(1),
  role: RoleSchema,
  email: z.email().optional(),
  displayName: z.string().optional(),
  joinedAt: z.iso.datetime().optional(),
});

export const IamAuditLogSchema = z.object({
  id: z.string().min(1),
  actorId: z.string().min(1),
  permission: PermissionSchema,
  outcome: z.enum(["allowed", "denied"]),
  timestampMs: z.number().int().nonnegative(),
  targetId: z.string().optional(),
  detail: z.string().optional(),
});

export type Role = z.infer<typeof RoleSchema>;
export type Permission = z.infer<typeof PermissionSchema>;
export type DeviceGrantScope = z.infer<typeof DeviceGrantScopeSchema>;
export type WorkspaceMember = z.infer<typeof WorkspaceMemberSchema>;
export type IamAuditLog = z.infer<typeof IamAuditLogSchema>;
