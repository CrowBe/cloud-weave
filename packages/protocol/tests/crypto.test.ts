import { beforeAll, describe, expect, test } from "vitest";
import {
  DEFAULT_LEASE_AUDIENCE, DEFAULT_LEASE_ISSUER, PublicCapabilityLeaseSchema,
  decodeBase64Url, encodeBase64Url, exportPrivateKeyBase64Url, exportPublicKeyBase64Url,
  generateEd25519KeyPair, importPrivateKeyBase64Url, importPublicKeyBase64Url,
  issueCapabilityLease, mintCapabilityLeaseJwt, signBytes, signChallengeNonce, stripLeaseToken,
  verifyBytes, verifyCapabilityLeaseEnvelope, verifyCapabilityLeaseJwt, verifyChallengeNonce,
} from "../src/index.js";
import type { CapabilityLeaseClaims, CapabilityLeaseRequest, VerifyCapabilityLeaseOptions } from "../src/index.js";

const encoder = new TextEncoder();
const claims: CapabilityLeaseClaims = {
  iss: "cloud-weave", aud: "harness", deviceId: "device-1", scope: ["device:inference", "device:exec"],
  nbf: 100, exp: 160, iat: 100, jti: "lease-1",
};
const options: VerifyCapabilityLeaseOptions = {
  issuer: claims.iss, audience: claims.aud, deviceId: claims.deviceId, scope: "device:inference", nowMs: 120_000,
};
const leaseRequest: CapabilityLeaseRequest = {
  id: "req-1",
  deviceId: "node-1",
  requestedBy: "demo-owner",
  scopes: ["device:exec", "device:inference"],
  requestedAtMs: 100_000,
  durationMs: 60_500,
};
let pair: CryptoKeyPair;
let jwt: string;

beforeAll(async () => {
  pair = await generateEd25519KeyPair();
  jwt = await mintCapabilityLeaseJwt(pair.privateKey, claims);
});

describe("Ed25519 & base64url", () => {
  test("exports base64url codecs and rejects non-canonical inputs", () => {
    const raw = encoder.encode("cloud-weave 🧵");
    const encoded = encodeBase64Url(raw);
    expect(decodeBase64Url(encoded)).toEqual(raw);
    expect(() => decodeBase64Url("abc")).not.toThrow();
    expect(() => decodeBase64Url("a")).toThrow(/Invalid base64url/);
    expect(() => decodeBase64Url("ab==")).toThrow(/Invalid base64url/);
    expect(() => decodeBase64Url("AB")).toThrow(/Noncanonical/);
  });

  test("exports and imports public and private keys and signs bytes and challenges", async () => {
    const exportedPub = await exportPublicKeyBase64Url(pair.publicKey);
    expect(exportedPub).toMatch(/^[\w-]{43}$/);
    const publicKey = await importPublicKeyBase64Url(exportedPub);

    const exportedPriv = await exportPrivateKeyBase64Url(pair.privateKey);
    const privateKey = await importPrivateKeyBase64Url(exportedPriv);

    const bytes = encoder.encode("lease test 🧪");
    const signature = await signBytes(privateKey, bytes);
    expect(signature).toHaveLength(64);
    await expect(verifyBytes(publicKey, bytes, signature)).resolves.toBe(true);
    await expect(verifyBytes(publicKey, encoder.encode("changed"), signature)).resolves.toBe(false);
    await expect(verifyBytes((await generateEd25519KeyPair()).publicKey, bytes, signature)).resolves.toBe(false);

    const nonce = "challenge-nonce-42";
    const challengeSig = await signChallengeNonce(privateKey, nonce);
    await expect(verifyChallengeNonce(publicKey, nonce, challengeSig)).resolves.toBe(true);
    await expect(verifyChallengeNonce(publicKey, "other-nonce", challengeSig)).resolves.toBe(false);
    await expect(verifyChallengeNonce(publicKey, nonce, "not valid!!")).resolves.toBe(false);
    await expect(verifyChallengeNonce((await generateEd25519KeyPair()).publicKey, nonce, challengeSig)).resolves.toBe(false);
  });

  test("mints and verifies a lease with one or more required scopes", async () => {
    await expect(verifyCapabilityLeaseJwt(pair.publicKey, jwt, options)).resolves.toEqual(claims);
    await expect(verifyCapabilityLeaseJwt(pair.publicKey, jwt, {
      ...options, scope: ["device:inference", "device:exec"], nowMs: 100_000,
    })).resolves.toEqual(claims);
    await expect(verifyCapabilityLeaseJwt(pair.publicKey, jwt, { ...options, nowMs: 159_999 })).resolves.toEqual(claims);
  });

  test.each([
    [{ nowMs: 160_000 }, /expired/],
    [{ nowMs: 99_999 }, /not active/],
    [{ nowMs: Number.NaN }, /verification time/],
    [{ issuer: "wrong" }, /issuer/],
    [{ audience: "wrong" }, /audience/],
    [{ deviceId: "wrong" }, /device mismatch/],
    [{ scope: "device:admin" }, /required scope/],
    [{ scope: ["device:exec", "device:admin"] }, /required scope/],
    [{ scope: [] }, /required scope/],
  ] satisfies [Partial<VerifyCapabilityLeaseOptions>, RegExp][])("rejects invalid semantics %j", async (patch, error) => {
    await expect(verifyCapabilityLeaseJwt(pair.publicKey, jwt, { ...options, ...patch })).rejects.toThrow(error);
  });

  test("rejects malformed tokens, a changed JWT header, payload and signature, and a wrong key", async () => {
    const parts = jwt.split(".");
    const payload = encodeBase64Url(encoder.encode(JSON.stringify({ ...claims, deviceId: "attacker" })));
    await expect(verifyCapabilityLeaseJwt(pair.publicKey, [parts[0], payload, parts[2]].join("."), options)).rejects.toThrow(/signature/);
    const changedSignature = encodeBase64Url(new Uint8Array(64));
    await expect(verifyCapabilityLeaseJwt(pair.publicKey, [parts[0], parts[1], changedSignature].join("."), options)).rejects.toThrow(/signature/);
    const header = encodeBase64Url(encoder.encode(JSON.stringify({ alg: "none", typ: "JWT" })));
    await expect(verifyCapabilityLeaseJwt(pair.publicKey, [header, ...parts.slice(1)].join("."), options)).rejects.toThrow(/EdDSA/);
    await expect(verifyCapabilityLeaseJwt(pair.publicKey, `${jwt}.extra`, options)).rejects.toThrow(/Malformed/);
    await expect(verifyCapabilityLeaseJwt(pair.publicKey, `${jwt}=`, options)).rejects.toThrow(/base64url/);
    await expect(verifyCapabilityLeaseJwt(pair.publicKey, "a".repeat(16385), options)).rejects.toThrow(/maximum/);
    await expect(verifyCapabilityLeaseJwt((await generateEd25519KeyPair()).publicKey, jwt, options)).rejects.toThrow(/signature/);
    await expect(mintCapabilityLeaseJwt(pair.privateKey, { ...claims, nbf: claims.exp })).rejects.toThrow(/Expiry/);
  });

  test("issues, strips, and verifies capability lease envelopes with strict parity", async () => {
    const { lease, token } = await issueCapabilityLease(pair.privateKey, leaseRequest, {
      leaseId: "lease-issued-1",
      nowMs: 100_789,
    });
    expect(lease.id).toBe("lease-issued-1");
    expect(lease.issuedAtMs).toBe(100_789);
    // Floor((100789 + 60500) / 1000) * 1000 === 161_000
    expect(lease.expiresAtMs).toBe(161_000);
    expect(lease.token).toBe(token);

    const publicLease = stripLeaseToken(lease);
    expect("token" in publicLease).toBe(false);
    expect(PublicCapabilityLeaseSchema.parse(publicLease)).toEqual(publicLease);

    const verified = await verifyCapabilityLeaseEnvelope(pair.publicKey, publicLease, token, {
      nowMs: 120_000,
      scope: "device:exec",
    });
    expect(verified).toMatchObject({
      iss: DEFAULT_LEASE_ISSUER,
      aud: DEFAULT_LEASE_AUDIENCE,
      jti: lease.id,
      deviceId: lease.deviceId,
      exp: 161,
    });

    // Also verifies with embedded token and default scope (all lease.scopes)
    await expect(verifyCapabilityLeaseEnvelope(pair.publicKey, lease, token, { nowMs: 120_000 })).resolves.toEqual(verified);

    // Rejects envelope parity violations
    await expect(verifyCapabilityLeaseEnvelope(pair.publicKey, { ...publicLease, status: "revoked" }, token, { nowMs: 120_000 }))
      .rejects.toThrow(/not active/);
    await expect(verifyCapabilityLeaseEnvelope(pair.publicKey, { ...lease, token: "other" }, token, { nowMs: 120_000 }))
      .rejects.toThrow(/token mismatch/);
    await expect(verifyCapabilityLeaseEnvelope(pair.publicKey, { ...publicLease, id: "other-id" }, token, { nowMs: 120_000 }))
      .rejects.toThrow(/ID mismatch/);
    await expect(verifyCapabilityLeaseEnvelope(pair.publicKey, publicLease, token, { deviceId: "other-node", nowMs: 120_000 }))
      .rejects.toThrow(/device mismatch/);
    await expect(verifyCapabilityLeaseEnvelope(pair.publicKey, { ...publicLease, expiresAtMs: 162_000 }, token, { nowMs: 120_000 }))
      .rejects.toThrow(/expiry mismatch/);
    await expect(verifyCapabilityLeaseEnvelope(pair.publicKey, { ...publicLease, scopes: ["device:exec", "device:admin"] }, token, {
      scope: "device:exec", nowMs: 120_000,
    })).rejects.toThrow(/scope mismatch/);
    await expect(verifyCapabilityLeaseEnvelope(pair.publicKey, publicLease, token, { scope: "device:admin", nowMs: 120_000 }))
      .rejects.toThrow(/required scope/);
    await expect(verifyCapabilityLeaseEnvelope(pair.publicKey, publicLease, token, { nowMs: 161_000 }))
      .rejects.toThrow(/expired/);
    await expect(verifyCapabilityLeaseEnvelope(pair.publicKey, publicLease, token, { issuer: "other-iss", nowMs: 120_000 }))
      .rejects.toThrow(/issuer/);
    await expect(verifyCapabilityLeaseEnvelope(pair.publicKey, publicLease, token, { audience: "other-aud", nowMs: 120_000 }))
      .rejects.toThrow(/audience/);

    // Issuance validation guards
    await expect(issueCapabilityLease(pair.privateKey, leaseRequest, { nowMs: -1 })).rejects.toThrow(/issuance time/);
    await expect(issueCapabilityLease(pair.privateKey, { ...leaseRequest, durationMs: 500 }, { nowMs: 100_000 }))
      .rejects.toThrow(/at least one second/);
  });
});
