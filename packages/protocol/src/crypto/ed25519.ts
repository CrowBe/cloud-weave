import { z } from "zod";
import { CapabilityLeaseRequestSchema, CapabilityLeaseSchema } from "../schemas/device.js";
import type { CapabilityLease, CapabilityLeaseRequest, PublicCapabilityLease } from "../schemas/device.js";
import { DeviceGrantScopeSchema } from "../schemas/iam.js";
import type { DeviceGrantScope } from "../schemas/iam.js";
import { decodeBase64Url, encodeBase64Url } from "./base64url.js";

const algorithm = "Ed25519";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export const DEFAULT_LEASE_ISSUER = "cloud-weave:default";
export const DEFAULT_LEASE_AUDIENCE = "cloud-weave:harness-node";

export const CapabilityLeaseClaimsSchema = z.object({
  iss: z.string().min(1),
  aud: z.string().min(1),
  deviceId: z.string().min(1),
  scope: z.array(DeviceGrantScopeSchema).min(1),
  exp: z.number().int().nonnegative(),
  nbf: z.number().int().nonnegative(),
  iat: z.number().int().nonnegative().optional(),
  jti: z.string().min(1).optional(),
}).refine((claims) => claims.nbf < claims.exp, { path: ["exp"], message: "Expiry must follow activation" });

export type CapabilityLeaseClaims = z.infer<typeof CapabilityLeaseClaimsSchema>;

export interface VerifyCapabilityLeaseOptions {
  issuer: string;
  audience: string;
  deviceId: string;
  scope: DeviceGrantScope | readonly DeviceGrantScope[];
  nowMs?: number;
}

export interface IssueCapabilityLeaseOptions {
  leaseId?: string;
  nowMs?: number;
  issuer?: string;
  audience?: string;
}

export interface VerifyCapabilityLeaseEnvelopeOptions {
  issuer?: string;
  audience?: string;
  deviceId?: string;
  scope?: DeviceGrantScope | readonly DeviceGrantScope[];
  nowMs?: number;
}

export async function generateEd25519KeyPair(): Promise<{ publicKey: CryptoKey; privateKey: CryptoKey }> {
  const key = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
  if (!("publicKey" in key) || !("privateKey" in key)) throw new Error("Expected an Ed25519 key pair");
  return key;
}

export async function exportPublicKeyBase64Url(publicKey: CryptoKey): Promise<string> {
  return encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", publicKey)));
}

export function importPublicKeyBase64Url(encoded: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", decodeBase64Url(encoded), algorithm, true, ["verify"]);
}

export async function exportPrivateKeyBase64Url(privateKey: CryptoKey): Promise<string> {
  return encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey)));
}

export function importPrivateKeyBase64Url(encoded: string, extractable = false): Promise<CryptoKey> {
  return crypto.subtle.importKey("pkcs8", decodeBase64Url(encoded), algorithm, extractable, ["sign"]);
}

export async function signBytes(privateKey: CryptoKey, bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.sign(algorithm, privateKey, new Uint8Array(bytes)));
}

export function verifyBytes(publicKey: CryptoKey, bytes: Uint8Array, signature: Uint8Array): Promise<boolean> {
  return crypto.subtle.verify(algorithm, publicKey, new Uint8Array(signature), new Uint8Array(bytes));
}

export async function signChallengeNonce(privateKey: CryptoKey, nonce: string): Promise<string> {
  return encodeBase64Url(await signBytes(privateKey, encoder.encode(nonce)));
}

export async function verifyChallengeNonce(
  publicKey: CryptoKey,
  nonce: string,
  signatureBase64Url: string,
): Promise<boolean> {
  try {
    return await verifyBytes(publicKey, encoder.encode(nonce), decodeBase64Url(signatureBase64Url));
  } catch {
    return false;
  }
}

export async function mintCapabilityLeaseJwt(privateKey: CryptoKey, claims: CapabilityLeaseClaims): Promise<string> {
  const header = encodeBase64Url(encoder.encode(JSON.stringify({ alg: "EdDSA", typ: "JWT" })));
  const payload = encodeBase64Url(encoder.encode(JSON.stringify(CapabilityLeaseClaimsSchema.parse(claims))));
  const content = `${header}.${payload}`;
  return `${content}.${encodeBase64Url(await signBytes(privateKey, encoder.encode(content)))}`;
}

const LeaseHeaderSchema = z.strictObject({ alg: z.literal("EdDSA"), typ: z.literal("JWT").optional() });

export async function verifyCapabilityLeaseJwt(
  publicKey: CryptoKey,
  jwt: string,
  options: VerifyCapabilityLeaseOptions,
): Promise<CapabilityLeaseClaims> {
  if (jwt.length > 16384) throw new Error("Capability lease exceeds maximum JWT length");
  const [header, payload, signature, ...extra] = jwt.split(".");
  if (!header || !payload || !signature || extra.length) throw new Error("Malformed capability lease JWT");
  LeaseHeaderSchema.parse(JSON.parse(decoder.decode(decodeBase64Url(header))));
  const valid = await verifyBytes(publicKey, encoder.encode(`${header}.${payload}`), decodeBase64Url(signature));
  if (!valid) throw new Error("Invalid capability lease signature");
  const claims = CapabilityLeaseClaimsSchema.parse(JSON.parse(decoder.decode(decodeBase64Url(payload))));
  const now = (options.nowMs ?? Date.now()) / 1000;
  if (!Number.isFinite(now)) throw new Error("Invalid capability lease verification time");
  if (now >= claims.exp) throw new Error("Capability lease expired");
  if (now < claims.nbf) throw new Error("Capability lease is not active yet");
  if (claims.iss !== options.issuer) throw new Error("Capability lease issuer mismatch");
  if (claims.aud !== options.audience) throw new Error("Capability lease audience mismatch");
  if (claims.deviceId !== options.deviceId) throw new Error("Capability lease device mismatch");
  const scopes = typeof options.scope === "string" ? [options.scope] : options.scope;
  if (!scopes.length || !scopes.every((scope) => claims.scope.includes(scope))) {
    throw new Error("Capability lease is missing a required scope");
  }
  return claims;
}

export async function issueCapabilityLease(
  privateKey: CryptoKey,
  request: CapabilityLeaseRequest,
  options: IssueCapabilityLeaseOptions = {},
): Promise<{ lease: CapabilityLease; token: string }> {
  const parsed = CapabilityLeaseRequestSchema.parse(request);
  const leaseId = options.leaseId ?? crypto.randomUUID();
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs) || nowMs < 0) throw new Error("Invalid capability lease issuance time");
  const issuedAtMs = Math.trunc(nowMs);
  const iat = Math.floor(issuedAtMs / 1000);
  const exp = Math.floor((issuedAtMs + parsed.durationMs) / 1000);
  if (exp <= iat) throw new Error("Capability lease duration must span at least one second");
  const expiresAtMs = exp * 1000;
  const scopes = [...new Set(parsed.scopes)];
  const token = await mintCapabilityLeaseJwt(privateKey, {
    iss: options.issuer ?? DEFAULT_LEASE_ISSUER,
    aud: options.audience ?? DEFAULT_LEASE_AUDIENCE,
    deviceId: parsed.deviceId,
    scope: scopes,
    nbf: iat,
    iat,
    exp,
    jti: leaseId,
  });
  const lease = CapabilityLeaseSchema.parse({
    id: leaseId,
    requestId: parsed.id,
    deviceId: parsed.deviceId,
    scopes,
    issuedAtMs,
    expiresAtMs,
    status: "active",
    token,
  });
  return { lease, token };
}

export async function verifyCapabilityLeaseEnvelope(
  publicKey: CryptoKey,
  lease: CapabilityLease,
  token: string,
  options: VerifyCapabilityLeaseEnvelopeOptions = {},
): Promise<CapabilityLeaseClaims> {
  const parsed = CapabilityLeaseSchema.parse(lease);
  if (parsed.status !== "active") throw new Error("Capability lease is not active");
  if (parsed.token !== undefined && parsed.token !== token) throw new Error("Capability lease token mismatch");
  const expectedDeviceId = options.deviceId ?? parsed.deviceId;
  if (parsed.deviceId !== expectedDeviceId) throw new Error("Capability lease device mismatch");
  const requiredScopes = options.scope === undefined
    ? parsed.scopes
    : (typeof options.scope === "string" ? [options.scope] : options.scope);
  if (!requiredScopes.length || !requiredScopes.every((scope) => parsed.scopes.includes(scope))) {
    throw new Error("Capability lease is missing a required scope");
  }
  const claims = await verifyCapabilityLeaseJwt(publicKey, token, {
    issuer: options.issuer ?? DEFAULT_LEASE_ISSUER,
    audience: options.audience ?? DEFAULT_LEASE_AUDIENCE,
    deviceId: expectedDeviceId,
    scope: requiredScopes,
    nowMs: options.nowMs,
  });
  if (claims.jti !== parsed.id) throw new Error("Capability lease ID mismatch");
  if (claims.deviceId !== parsed.deviceId) throw new Error("Capability lease device mismatch");
  if (claims.exp * 1000 !== parsed.expiresAtMs) throw new Error("Capability lease expiry mismatch");
  if (!parsed.scopes.every((scope) => claims.scope.includes(scope))) {
    throw new Error("Capability lease scope mismatch");
  }
  return claims;
}

export function stripLeaseToken(lease: CapabilityLease): PublicCapabilityLease {
  const { token: _token, ...rest } = lease;
  return rest;
}
