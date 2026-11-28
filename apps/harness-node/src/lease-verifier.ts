import {
  DEFAULT_LEASE_AUDIENCE,
  DEFAULT_LEASE_ISSUER,
  importPublicKeyBase64Url,
  scopeForDeviceTool,
  verifyCapabilityLeaseEnvelope,
} from "@cloud-weave/protocol";
import type { CapabilityLease, CapabilityLeaseClaims, DeviceGrantScope } from "@cloud-weave/protocol";

export type LeaseInvocationTarget =
  | { readonly scope: DeviceGrantScope }
  | { readonly toolName: string };

interface CachedLease {
  readonly lease: CapabilityLease;
  readonly token: string;
  readonly expiresAt: number;
}

export class LeaseVerifier {
  private readonly key: Promise<CryptoKey>;
  private readonly cache = new Map<string, CachedLease>();
  private readonly revoked = new Map<string, number>();

  constructor(
    publicKey: string,
    private readonly deviceId: string,
    private readonly now: () => number = Date.now,
  ) {
    this.key = importPublicKeyBase64Url(publicKey);
  }

  private prune(): void {
    const now = this.now();
    for (const [id, { expiresAt }] of this.cache) {
      if (now >= expiresAt) this.cache.delete(id);
    }
    for (const [id, expiresAt] of this.revoked) {
      if (now >= expiresAt) this.revoked.delete(id);
    }
  }

  async push(lease: CapabilityLease, token: string): Promise<void> {
    this.prune();
    if (this.revoked.has(lease.id)) throw new Error("Capability lease has been revoked");
    await verifyCapabilityLeaseEnvelope(await this.key, lease, token, {
      issuer: DEFAULT_LEASE_ISSUER,
      audience: DEFAULT_LEASE_AUDIENCE,
      deviceId: this.deviceId,
      nowMs: this.now(),
    });
    if (this.revoked.has(lease.id)) throw new Error("Capability lease has been revoked");
    this.cache.set(lease.id, { lease, token, expiresAt: lease.expiresAtMs });
  }

  revoke(id: string): void {
    this.prune();
    this.revoked.set(id, this.cache.get(id)?.expiresAt ?? this.now() + 3_600_000);
    this.cache.delete(id);
  }

  clear(): void {
    this.cache.clear();
  }

  async verifyInvocation(
    leaseId: string | undefined,
    target: LeaseInvocationTarget,
  ): Promise<CapabilityLeaseClaims> {
    const scope = "toolName" in target ? scopeForDeviceTool(target.toolName) : target.scope;
    if (!scope) throw new Error("Unknown device tool");
    this.prune();
    if (!leaseId) throw new Error("No capability lease is bound to this stream");
    if (this.revoked.has(leaseId)) throw new Error("Capability lease has been revoked");
    const entry = this.cache.get(leaseId);
    if (!entry) throw new Error("No capability lease is bound to this stream");
    const claims = await verifyCapabilityLeaseEnvelope(await this.key, entry.lease, entry.token, {
      issuer: DEFAULT_LEASE_ISSUER,
      audience: DEFAULT_LEASE_AUDIENCE,
      deviceId: this.deviceId,
      scope,
      nowMs: this.now(),
    });
    if (this.cache.get(leaseId) !== entry || this.revoked.has(leaseId)) {
      throw new Error("Lease is no longer active");
    }
    return claims;
  }
}
