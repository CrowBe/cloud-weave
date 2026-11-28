import { z } from "zod";
import { DeviceGrantScopeSchema } from "./iam.js";

const id = z.string().min(1);
const nonnegative = z.number().nonnegative();
const percent = z.number().min(0).max(100);
const timestampMs = z.number().int().nonnegative();

export const NodeIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
export const PublicKeyBase64UrlSchema = z.base64url().length(43);

export const DeviceGpuTelemetrySchema = z.object({
  gpuName: id,
  vramTotalMb: nonnegative,
  vramFreeMb: nonnegative,
  gpuLoadPct: percent,
  loadedModels: z.array(id),
  temperatureC: z.number().nullable(),
}).refine((gpu) => gpu.vramFreeMb <= gpu.vramTotalMb, {
  path: ["vramFreeMb"], message: "Free VRAM exceeds total VRAM",
});

export const DeviceHardwareStateSchema = z.object({
  os: id,
  arch: id,
  cpuCores: z.number().int().positive(),
  ramTotalMb: nonnegative,
  ramFreeMb: nonnegative,
  batteryPct: percent.nullable(),
  thermalState: z.enum(["nominal", "fair", "serious", "critical", "unknown"]),
  localClis: z.array(id),
  localModels: z.array(id),
  gpus: z.array(DeviceGpuTelemetrySchema),
  desktopInputIdleMs: nonnegative,
  autoSuspended: z.boolean(),
}).refine((hardware) => hardware.ramFreeMb <= hardware.ramTotalMb, {
  path: ["ramFreeMb"], message: "Free RAM exceeds total RAM",
});

export const DeviceNodeRecordSchema = z.object({
  id: NodeIdSchema,
  name: id,
  status: z.enum(["online", "offline"]),
  lastHeartbeatAtMs: timestampMs.nullable(),
  statusUpdatedAtMs: timestampMs.optional(),
  hardware: DeviceHardwareStateSchema.nullable(),
  grants: z.array(DeviceGrantScopeSchema),
  publicKey: PublicKeyBase64UrlSchema.optional(),
});

export const CapabilityLeaseRequestSchema = z.object({
  id,
  deviceId: id,
  requestedBy: id,
  scopes: z.array(DeviceGrantScopeSchema).min(1),
  requestedAtMs: timestampMs,
  durationMs: z.number().int().positive(),
  reason: z.string().optional(),
});

const CapabilityLeaseBaseSchema = z.object({
  id,
  deviceId: id,
  requestId: id,
  scopes: z.array(DeviceGrantScopeSchema).min(1),
  issuedAtMs: timestampMs,
  expiresAtMs: timestampMs,
  status: z.enum(["active", "revoked", "expired"]),
  token: id.optional(),
});

export const CapabilityLeaseSchema = CapabilityLeaseBaseSchema.refine((lease) => lease.expiresAtMs > lease.issuedAtMs, {
  path: ["expiresAtMs"], message: "Expiry must follow issuance",
});

export const PublicCapabilityLeaseSchema = CapabilityLeaseBaseSchema.omit({ token: true }).refine(
  (lease) => lease.expiresAtMs > lease.issuedAtMs,
  { path: ["expiresAtMs"], message: "Expiry must follow issuance" },
);

export type DeviceGpuTelemetry = z.infer<typeof DeviceGpuTelemetrySchema>;
export type DeviceHardwareState = z.infer<typeof DeviceHardwareStateSchema>;
export type DeviceNodeRecord = z.infer<typeof DeviceNodeRecordSchema>;
export type CapabilityLeaseRequest = z.infer<typeof CapabilityLeaseRequestSchema>;
export type CapabilityLease = z.infer<typeof CapabilityLeaseSchema>;
export type PublicCapabilityLease = z.infer<typeof PublicCapabilityLeaseSchema>;
