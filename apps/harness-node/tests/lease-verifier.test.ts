import {
  DEFAULT_LEASE_AUDIENCE,
  DEFAULT_LEASE_ISSUER,
  exportPublicKeyBase64Url,
  generateEd25519KeyPair,
  mintCapabilityLeaseJwt,
} from "@cloud-weave/protocol";
import type { CapabilityLease, CapabilityLeaseClaims } from "@cloud-weave/protocol";
import { expect, test } from "vitest";
import { LeaseVerifier } from "../src/lease-verifier.js";

test("re-verifies the bound lease envelope on every invocation, including scope, unknown tools, expiry, and revocation", async () => {
  const { privateKey, publicKey } = await generateEd25519KeyPair();
  const lease: CapabilityLease = {
    id: "one",
    deviceId: "node",
    scopes: ["device:exec"],
    status: "active",
    requestId: "req",
    issuedAtMs: 100_000,
    expiresAtMs: 120_000,
  };
  const claims: CapabilityLeaseClaims = {
    jti: lease.id,
    iss: DEFAULT_LEASE_ISSUER,
    aud: DEFAULT_LEASE_AUDIENCE,
    deviceId: "node",
    scope: lease.scopes,
    nbf: 100,
    exp: 120,
  };
  const token = await mintCapabilityLeaseJwt(privateKey, claims);
  let now = 101_000;
  const verifier = new LeaseVerifier(await exportPublicKeyBase64Url(publicKey), "node", () => now);

  await expect(verifier.verifyInvocation("one", { toolName: "fs.read" })).rejects.toThrow("No capability lease");
  await expect(verifier.verifyInvocation(undefined, { toolName: "fs.read" })).rejects.toThrow("No capability lease");
  await expect(verifier.push(lease, token.replace(/\.[^.]+$/, ".AA"))).rejects.toThrow();
  await expect(verifier.push(lease, await mintCapabilityLeaseJwt(privateKey, { ...claims, deviceId: "other" }))).rejects.toThrow("device mismatch");

  await verifier.push(lease, token);
  await expect(verifier.verifyInvocation("one", { toolName: "fs.read" })).resolves.toMatchObject({ jti: lease.id });
  await expect(verifier.verifyInvocation("other", { toolName: "fs.read" })).rejects.toThrow("No capability lease");
  await expect(verifier.verifyInvocation("one", { toolName: "desktop.capture" })).rejects.toThrow("required scope");
  await expect(verifier.verifyInvocation("one", { scope: "device:inference" })).rejects.toThrow("required scope");
  await expect(verifier.verifyInvocation("one", { toolName: "unknown.tool" })).rejects.toThrow("Unknown device tool");

  verifier.clear();
  await expect(verifier.verifyInvocation("one", { toolName: "fs.read" })).rejects.toThrow("No capability lease");
  await verifier.push(lease, token);
  await expect(verifier.verifyInvocation("one", { toolName: "fs.read" })).resolves.toMatchObject({ jti: lease.id });

  verifier.revoke(lease.id);
  await expect(verifier.push(lease, token)).rejects.toThrow("revoked");
  await expect(verifier.verifyInvocation("one", { toolName: "fs.read" })).rejects.toThrow("revoked");

  now = 121_000;
  await expect(verifier.push(lease, token)).rejects.toThrow("expired");
});
