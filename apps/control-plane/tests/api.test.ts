import {
  BootstrapPayloadSchema, encodeBase64Url, exportPublicKeyBase64Url, generateEd25519KeyPair, LoopbackGrantSchema,
} from "@cloud-weave/protocol";
import { demoHardware } from "@cloud-weave/protocol/demo";
import { afterEach, expect, test, vi } from "vitest";
import { app } from "../src/server/app.js";
import { LOOPBACK_CLIENT_ID } from "../src/server/durable-objects/oauth-vault.js";
import { ApiError } from "../src/server/storage.js";
import { createVoidBindingsContext, verifyAccessServiceToken } from "../src/server/void-bindings.js";
import type { ControlPlaneEnv } from "../src/server/void-bindings.js";
import { memoryStorage } from "./sqlite-fixture.js";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(readonly ctx: DurableObjectState, readonly env: ControlPlaneEnv) {}
  },
}));

const origin = "http://127.0.0.1:8787";
const appendAudit = vi.fn();
const store = {
  appendAudit,
  denyLease: vi.fn(() => { throw new ApiError(404, "Lease request not found"); }),
  approveLease: vi.fn(() => { throw Object.assign(new Error("Lease request not found"), { status: 404, remote: true }); }),
};
const env = { APP_ORIGIN: origin, WORKSPACE_DO: { getByName: () => store } } as unknown as ControlPlaneEnv;

afterEach(() => vi.unstubAllGlobals());

test("validates request bodies and rejects viewer actions before invoking storage", async () => {
  const deny = "/api/fleet/leases/unknown/deny";
  const viewer = await app.request(origin + deny, { method: "POST", headers: { "X-Cloud-Weave-Actor": "viewer-a", "X-Cloud-Weave-Role": "viewer" } }, env);
  expect(viewer.status).toBe(403);
  expect(appendAudit).toHaveBeenCalledWith(expect.objectContaining({ actorId: "viewer-a", permission: "fleet:approve_lease", outcome: "denied" }));
  expect(store.denyLease).not.toHaveBeenCalled();
  const missing = await app.request(origin + deny, { method: "POST" }, env);
  expect(missing.status).toBe(404);
  expect((await app.request(origin + "/api/fleet/leases/unknown/approve", { method: "POST" }, env)).status).toBe(404);
  const invalid = await app.request(origin + "/api/fleet/leases/request", { method: "POST", body: '{"deviceId":"node","scopes":["invalid"]}' }, env);
  expect(invalid.status).toBe(400);
  expect((await app.request(origin + "/api/fleet/leases/request", { method: "POST", body: "{broken" }, env)).status).toBe(400);
});

test("rejects cross-origin CSRF writes and WebSocket upgrades", async () => {
  const csrfPost = await app.request(origin + "/api/sessions", {
    method: "POST",
    headers: { Origin: "https://evil.example" },
    body: JSON.stringify({ title: "hijack" }),
  }, env);
  expect(csrfPost.status).toBe(403);

  const csrfWs = await app.request(origin + "/agents/session-do/8c80d41e-c745-4d7a-8cb1-0c76f2cc230a", {
    headers: { Origin: "https://evil.example", Upgrade: "websocket" },
  }, env);
  expect(csrfWs.status).toBe(403);
});

test("guards the seed route, enforces fail-closed non-local testSeed and loopback OAuth guards, and forwards SPA requests", async () => {
  expect((await app.request(origin + "/api/seed", { method: "POST" }, env)).status).toBe(404);
  expect((await app.request(origin + "/api/oauth/codex/loopback/authorize", {}, env)).status).toBe(404);

  const nonLocalSeedEnv = {
    ...env,
    APP_ORIGIN: "https://weave.example.org",
    CLOUD_WEAVE_ENABLE_TEST_SEED: "1",
  } as ControlPlaneEnv;
  expect((await app.request("https://weave.example.org/api/seed", { method: "POST" }, nonLocalSeedEnv)).status).toBe(404);
  expect((await app.request("https://weave.example.org/api/oauth/codex/loopback/authorize", {}, nonLocalSeedEnv)).status).toBe(404);

  const localSeedEnv = { ...env, CLOUD_WEAVE_ENABLE_TEST_SEED: "1" } as ControlPlaneEnv;
  const query = new URLSearchParams({
    client_id: LOOPBACK_CLIENT_ID,
    response_type: "code",
    code_challenge_method: "S256",
    code_challenge: "A".repeat(43),
    state: "B".repeat(43),
    redirect_uri: `${origin}/api/oauth/codex/callback`,
  });
  const loopback = await app.request(`${origin}/api/oauth/codex/loopback/authorize?${query}`, {}, localSeedEnv);
  expect(loopback.status).toBe(200);
  expect(LoopbackGrantSchema.parse(await loopback.json()).state).toBe("B".repeat(43));

  const bindings = { ...env, ASSETS: { fetch: () => new Response("app-shell") } as unknown as Fetcher };
  const spa = await app.request(origin + "/console", {}, bindings);
  expect(await spa.text()).toBe("app-shell");
  expect((await app.request(origin + "/api/foo", {}, bindings)).status).toBe(404);
});

test("validates BootstrapPayloadSchema on /api/bootstrap and /api/seed and preserves seeded hardware on /api/fleet/nodes/:nodeId", async () => {
  const { WorkspaceDO } = await import("../src/server/durable-objects/workspace-do.js");
  const db = memoryStorage();
  try {
    const getSnapshot = vi.fn(async () => ({ status: "online" as const, lastHeartbeatAtMs: 500, hardware: null }));
    const snapshot = vi.fn((id: string) => ({ id, messages: [], run: null }));
    const seedDemo = vi.fn();
    let workspaceDo!: InstanceType<typeof WorkspaceDO>;
    const bindings = {
      APP_ORIGIN: origin,
      CLOUD_WEAVE_ENABLE_TEST_SEED: "1",
      WORKSPACE_DO: { getByName: () => workspaceDo },
      DEVICE_NODE_DO: { getByName: () => ({ getSnapshot, revokeLeases: vi.fn() }) },
      SESSION_DO: { getByName: () => ({ snapshot, seedDemo }) },
    } as unknown as ControlPlaneEnv;
    workspaceDo = new WorkspaceDO({ storage: db.storage, waitUntil: vi.fn() } as unknown as DurableObjectState, bindings);

    const seedRes = await app.request(origin + "/api/seed", {
      method: "POST",
      body: JSON.stringify({ nowMs: 1_700_000_000_000, reset: true }),
    }, bindings);
    expect(seedRes.status).toBe(200);
    const seedPayload = BootstrapPayloadSchema.parse(await seedRes.json());
    expect(seedPayload.capabilities).toEqual({ local: true, testSeed: true });

    const bootstrapRes = await app.request(origin + "/api/bootstrap", {}, bindings);
    expect(bootstrapRes.status).toBe(200);
    const bootstrapPayload = BootstrapPayloadSchema.parse(await bootstrapRes.json());
    expect(bootstrapPayload.serverTimeMs).toBeGreaterThan(0);

    // Register demo node with a public key so getDeviceLive queries DEVICE_NODE_DO.getSnapshot (which returns hardware: null).
    const pub = await exportPublicKeyBase64Url((await generateEd25519KeyPair()).publicKey);
    const reg = await app.request(origin + "/api/fleet/nodes", {
      method: "POST",
      body: JSON.stringify({ id: "arch-hypr-gpu01", name: "Arch Hyprland RTX 4090", publicKey: pub, mock: true }),
    }, bindings);
    expect(reg.status).toBe(201);

    const nodeRes = await app.request(origin + "/api/fleet/nodes/arch-hypr-gpu01", {}, bindings);
    expect(nodeRes.status).toBe(200);
    await expect(nodeRes.json()).resolves.toMatchObject({
      id: "arch-hypr-gpu01",
      status: "online",
      hardware: demoHardware("arch-hypr-gpu01"),
    });
  } finally {
    db.close();
  }
});

test("checks both configured Cloudflare Access service token headers", async () => {
  const bindings = { ...env, CF_ACCESS_CLIENT_ID: "service-id", CF_ACCESS_CLIENT_SECRET: "test-secret" };
  const headers = new Headers({ "CF-Access-Client-Id": "service-id", "CF-Access-Client-Secret": "test-secret" });
  expect(verifyAccessServiceToken(headers, bindings)).toBe(true);
  expect(verifyAccessServiceToken(headers, { ...bindings, CF_ACCESS_CLIENT_SECRET: undefined })).toBe(false);
  headers.set("CF-Access-Client-Secret", "wrong-secret");
  expect(verifyAccessServiceToken(headers, bindings)).toBe(false);
  const response = await app.request(origin + "/ws/node/node-a", { headers }, bindings);
  expect(response.status).toBe(403);
});

test("accepts a signed Access identity and rejects forged JWTs, wrong audiences, and production role headers", async () => {
  const keys = await crypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  }, true, ["verify", "sign"]);
  const publicKey = await crypto.subtle.exportKey("jwk", keys.publicKey);
  const audience = "test-app";
  const issuer = "https://team.cloudflareaccess.com";
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ keys: [{ ...publicKey, kid: "test-key" }] })));
  const encode = (value: unknown) => encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
  const makeJwt = async (aud: string) => {
    const content = `${encode({ kid: "test-key", alg: "RS256" })}.${encode({
      iss: issuer,
      sub: "subject",
      email: "owner@example.org",
      aud: [aud],
      exp: Math.floor(Date.now() / 1000) + 60,
    })}`;
    const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(content));
    return `${content}.${encodeBase64Url(new Uint8Array(signature))}`;
  };
  const bindings = {
    ...env,
    APP_ORIGIN: "https://weave.example.org",
    CF_ACCESS_TEAM_DOMAIN: issuer,
    CF_ACCESS_AUD: audience,
    CLOUD_WEAVE_OWNER_ID: "owner@example.org",
  };
  const identity = (jwt?: string) => createVoidBindingsContext(new Request("https://weave.example.org/api/bootstrap", {
    headers: { "X-Cloud-Weave-Role": "owner", ...(jwt ? { "Cf-Access-Jwt-Assertion": jwt } : {}) },
  }), bindings);
  await expect(identity()).resolves.toMatchObject({ actor: { role: null } });
  const valid = await makeJwt(audience);
  await expect(identity(valid)).resolves.toMatchObject({ actor: { id: "owner@example.org", role: "owner" } });
  await expect(identity(valid.replace(/\.[^.]+$/, ".AAAA"))).resolves.toMatchObject({ actor: { role: null } });
  await expect(identity(await makeJwt("other-app"))).resolves.toMatchObject({ actor: { role: null } });
});
