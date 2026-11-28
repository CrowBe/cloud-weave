import {
  BootstrapPayloadSchema, DEFAULT_ROUTING_POLICY, exportPublicKeyBase64Url, generateEd25519KeyPair,
} from "@cloud-weave/protocol";
import { demoHardware } from "@cloud-weave/protocol/demo";
import { afterEach, describe, expect, test, vi } from "vitest";
import { applyMigrations } from "../src/server/durable-objects/migrations.js";
import { LOOPBACK_CLIENT_ID, loopbackAuthorize, OAuthVault } from "../src/server/durable-objects/oauth-vault.js";
import { ToolCatalog } from "../src/server/durable-objects/tool-catalog.js";
import type { ControlPlaneEnv } from "../src/server/void-bindings.js";
import { memoryStorage } from "./sqlite-fixture.js";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(readonly ctx: DurableObjectState, readonly env: ControlPlaneEnv) {}
  },
}));

const env = (partial: Partial<ControlPlaneEnv> = {}) => ({ APP_ORIGIN: "http://127.0.0.1:8787", ...partial }) as ControlPlaneEnv;
const fixture = async (bindings = env()) => {
  const { WorkspaceDO } = await import("../src/server/durable-objects/workspace-do.js");
  const db = memoryStorage();
  const waitUntil = vi.fn();
  const ctx = { storage: db.storage, waitUntil } as unknown as DurableObjectState;
  return { ...db, ctx, waitUntil, store: new WorkspaceDO(ctx, bindings), WorkspaceDO };
};

afterEach(() => vi.unstubAllGlobals());

test("applies migrations once, in numeric order, and rolls back a failed version", () => {
  const { storage, close } = memoryStorage();
  try {
    const migrations = [
      { version: 2, sql: "INSERT INTO test_data VALUES ('installed')" },
      { version: 1, sql: "CREATE TABLE test_data (value TEXT)" },
    ];
    applyMigrations(storage.sql, migrations, storage.transactionSync);
    applyMigrations(storage.sql, migrations, storage.transactionSync);
    expect(storage.sql.exec("SELECT * FROM test_data").toArray()).toEqual([{ value: "installed" }]);
    expect(() => applyMigrations(storage.sql, [{ version: 3, sql: "ALTER TABLE test_data ADD COLUMN next; SELECT missing FROM test_data;" }],
      storage.transactionSync)).toThrow();
    expect(storage.sql.exec("SELECT version FROM _cw_migrations ORDER BY version").toArray()).toEqual([{ version: 1 }, { version: 2 }]);
    expect(storage.sql.exec("SELECT * FROM test_data").toArray()).toEqual([{ value: "installed" }]);
  } finally {
    close();
  }
});

describe("WorkspaceDO fleet choreography and storage", () => {
  test("coordinates setGrants, approveLease, denyLease, revokeLease, and revokeAll with DO stubs", async () => {
    const revokeLeases = vi.fn(async () => undefined);
    const getSnapshot = vi.fn(async () => ({ status: "online" as const, lastHeartbeatAtMs: 500, hardware: null }));
    const resume = vi.fn(async () => ({ status: "done" as const, events: [] }));
    const bindings = env({
      CLOUD_WEAVE_ENABLE_TEST_SEED: "1",
      CLOUD_WEAVE_MOCK_INFERENCE: "1",
      DEVICE_NODE_DO: { getByName: () => ({ revokeLeases, getSnapshot }) } as unknown as ControlPlaneEnv["DEVICE_NODE_DO"],
      SESSION_DO: { getByName: () => ({ resume }) } as unknown as ControlPlaneEnv["SESSION_DO"],
    });
    const { ctx, waitUntil, store, close, WorkspaceDO } = await fixture(bindings);
    try {
      const pub = await exportPublicKeyBase64Url((await generateEd25519KeyPair()).publicKey);
      const registered = await store.registerDevice({ id: "node-a", name: "Node A", actorId: "actor-a", publicKey: pub });
      expect(registered.node?.grants).toEqual(["device:inference"]);
      await expect(store.registerDevice({ id: "node-a", name: "Other owner", actorId: "actor-b", publicKey: pub })).rejects.toMatchObject({ status: 409 });

      const revived = new WorkspaceDO(ctx, bindings);
      await expect(revived.publicKey()).resolves.toBe(registered.workspacePublicKey);

      expect(() => store.requestLease({ deviceId: "node-a", requestedBy: "actor-a", scopes: ["device:exec"], durationMs: 60_000 }))
        .toThrow("has not granted");

      const updated = await store.setGrants("node-a", ["device:exec", "device:inference"]);
      expect(updated.grants).toEqual(["device:exec", "device:inference"]);
      expect(updated.status).toBe("online");

      const req1 = store.requestLease(
        { deviceId: "node-a", requestedBy: "actor-a", scopes: ["device:exec"], durationMs: 60_000 },
        "session-1",
      );
      const approvals = await Promise.allSettled([store.approveLease(req1.id), store.approveLease(req1.id)]);
      expect(approvals.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(waitUntil).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledWith("actor-a", req1.id);

      const minted = approvals.find((entry) => entry.status === "fulfilled")?.value;
      if (!minted?.token) throw new Error("Expected a minted JWT");
      expect(store.findActiveLease("actor-b", "node-a", "device:exec")).toBeNull();
      await expect(store.authorizeLease(minted.token, "node-a", "device:exec")).resolves.toMatchObject({ status: "active" });
      await expect(store.authorizeLease(minted.token, "node-a", "device:admin")).rejects.toThrow();
      expect(store.getLeases()[0]).not.toHaveProperty("token");

      const req2 = store.requestLease(
        { deviceId: "node-a", requestedBy: "actor-a", scopes: ["device:inference"], durationMs: 60_000 },
        "session-2",
      );
      expect(store.denyLease(req2.id).status).toBe("denied");
      expect(waitUntil).toHaveBeenCalledTimes(2);
      expect(resume).toHaveBeenCalledWith("actor-a", req2.id);

      // Removing a grant revokes invalidated leases and fans out to DeviceNodeDO.
      const stripped = await store.setGrants("node-a", ["device:inference"]);
      expect(stripped.grants).toEqual(["device:inference"]);
      expect(revokeLeases).toHaveBeenCalledWith([minted.id]);
      await expect(store.authorizeLease(minted.token, "node-a")).rejects.toMatchObject({ status: 403 });

      // Direct revokeLease & revokeAll fan out to DeviceNodeDO.
      const req3 = store.requestLease({ deviceId: "node-a", requestedBy: "actor-a", scopes: ["device:inference"], durationMs: 60_000 });
      const lease3 = await store.approveLease(req3.id);
      const revoked3 = await store.revokeLease(lease3.id);
      expect(revoked3.status).toBe("revoked");
      expect(revokeLeases).toHaveBeenCalledWith([lease3.id]);

      const req4 = store.requestLease({ deviceId: "node-a", requestedBy: "actor-a", scopes: ["device:inference"], durationMs: 60_000 });
      const lease4 = await store.approveLease(req4.id);
      const allRevoked = await store.revokeAll("node-a");
      expect(allRevoked.map(({ id }) => id)).toEqual([lease4.id]);
      expect(revokeLeases).toHaveBeenCalledWith([lease4.id]);
    } finally {
      close();
    }
  });

  test("preserves seeded hardware when live snapshot hardware is null or getSnapshot fails", async () => {
    let failSnapshot = false;
    const getSnapshot = vi.fn(async () => {
      if (failSnapshot) throw new Error("DO unreachable");
      return { status: "online" as const, lastHeartbeatAtMs: 999, hardware: null };
    });
    const snapshot = vi.fn((id: string) => ({ id, messages: [], run: null }));
    const seedDemo = vi.fn();
    const bindings = env({
      CLOUD_WEAVE_ENABLE_TEST_SEED: "1",
      DEVICE_NODE_DO: { getByName: () => ({ getSnapshot, revokeLeases: vi.fn() }) } as unknown as ControlPlaneEnv["DEVICE_NODE_DO"],
      SESSION_DO: { getByName: () => ({ snapshot, seedDemo }) } as unknown as ControlPlaneEnv["SESSION_DO"],
    });
    const { store, close } = await fixture(bindings);
    try {
      const seeded = await store.seedDemoFixture(1_700_000_000_000);
      expect(BootstrapPayloadSchema.parse(seeded).capabilities).toEqual({ local: true, testSeed: true });
      const pub = await exportPublicKeyBase64Url((await generateEd25519KeyPair()).publicKey);
      await store.registerDevice({ id: "arch-hypr-gpu01", name: "Arch Hyprland RTX 4090", actorId: "demo-owner", publicKey: pub, mock: true });

      const live = await store.getDeviceLive("arch-hypr-gpu01");
      expect(live?.status).toBe("online");
      expect(live?.hardware).toEqual(demoHardware("arch-hypr-gpu01"));

      failSnapshot = true;
      const fallback = await store.getDeviceLive("arch-hypr-gpu01");
      expect(fallback?.hardware).toEqual(demoHardware("arch-hypr-gpu01"));
    } finally {
      close();
    }
  });

  test("supports seed reset preserving live connected mock nodes and enforces fail-closed non-local testSeed", async () => {
    const revokeLeases = vi.fn(async () => undefined);
    const getSnapshot = vi.fn(async () => ({ status: "online" as const, lastHeartbeatAtMs: 500, hardware: demoHardware("arch-hypr-gpu01") }));
    const seedDemo = vi.fn();
    const snapshot = vi.fn((id: string) => ({ id, messages: [], run: null }));
    const bindings = env({
      CLOUD_WEAVE_ENABLE_TEST_SEED: "1",
      DEVICE_NODE_DO: { getByName: () => ({ getSnapshot, revokeLeases }) } as unknown as ControlPlaneEnv["DEVICE_NODE_DO"],
      SESSION_DO: { getByName: () => ({ seedDemo, snapshot }) } as unknown as ControlPlaneEnv["SESSION_DO"],
    });
    const { store, close } = await fixture(bindings);
    try {
      const pub = await exportPublicKeyBase64Url((await generateEd25519KeyPair()).publicKey);
      await store.registerDevice({ id: "arch-hypr-gpu01", name: "Live Mock", actorId: "demo-owner", publicKey: pub, mock: true });
      await store.addTool({ name: "custom.temp", description: "temp tool", source: "edge", riskLevel: "low", inputSchema: true });
      const req = store.requestLease({ deviceId: "arch-hypr-gpu01", requestedBy: "demo-owner", scopes: ["device:exec"], durationMs: 60_000 });
      const lease = await store.approveLease(req.id);

      const resetPayload = await store.seedDemoFixture(1_700_000_000_000, { id: "demo-owner", role: "owner" }, true);
      expect(BootstrapPayloadSchema.parse(resetPayload).fleet.leases).toEqual([]);
      expect(revokeLeases).toHaveBeenCalledWith([lease.id]);
      expect(store.getDevice("arch-hypr-gpu01")?.publicKey).toBe(pub);
      expect((await store.searchTools("temp tool", 5)).some(({ tool }) => tool.name === "custom.temp")).toBe(false);
      expect(seedDemo).toHaveBeenCalledWith(expect.any(String), 1_700_000_000_000, true);
    } finally {
      close();
    }

    const nonLocal = await fixture(env({ APP_ORIGIN: "https://weave.example.org", CLOUD_WEAVE_ENABLE_TEST_SEED: "1" }));
    try {
      await expect(nonLocal.store.seedDemoFixture(1_700_000_000_000)).rejects.toMatchObject({ status: 404 });
      const pub = await exportPublicKeyBase64Url((await generateEd25519KeyPair()).publicKey);
      const reg = await nonLocal.store.registerDevice({ id: "prod-node", name: "Prod", actorId: "owner", publicKey: pub, mock: true });
      expect(reg.node?.grants).toEqual(["device:inference"]);
    } finally {
      nonLocal.close();
    }
  });

  test("preserves the last owner and queries filtered trace, repair entries, and IAM audit data", async () => {
    const { store, close } = await fixture();
    try {
      const owner = { id: "owner", role: "owner" as const };
      expect(store.changeMember(owner, { userId: "owner", role: "owner" })).toBe(true);
      expect(store.changeMember(owner, "owner")).toBe(false);
      expect(store.listAudit({ outcome: "denied" })).toHaveLength(1);
      const repair = { id: "repair", toolName: "fs.read", path: "$tool", reason: "typo", before: "fs.rea", after: "fs.read" };
      store.ingestSpan({
        traceId: "trace",
        spanId: "span",
        name: "session.lint",
        service: "control-plane",
        kind: "internal",
        status: "ok",
        startTimeMs: 10,
        endTimeMs: 20,
        durationMs: 10,
        attributes: {},
        lintRepairs: [repair],
      });
      expect(store.queryTraces({ fromMs: 15, query: "  LINT  " })).toHaveLength(1);
      expect(store.queryTraces({ fromMs: 21 })).toHaveLength(0);
      expect(store.queryTraces({ repairedOnly: true })).toHaveLength(1);
      expect(store.queryRepairs({ traceId: "trace", toolName: "fs.read" })).toEqual([
        { traceId: "trace", spanId: "span", repair },
      ]);
      expect(store.patchRoutingPolicy({ mode: "cost_first" })).toMatchObject({ mode: "cost_first" });
      expect(store.resetRoutingPolicy()).toEqual(DEFAULT_ROUTING_POLICY);
    } finally {
      close();
    }
  });
});

describe("OAuthVault", () => {
  test("encrypts PKCE/tokens, reports redirect mode, refuses replay, and prevents refresh/disconnect race", async () => {
    const { storage, close } = await fixture();
    try {
      let resolveRefresh!: (response: Response) => void;
      const refreshStarted = new Promise<void>((resolve) => {
        const exchange = vi.fn(async (_url: string, options: RequestInit) => {
          const body = String(options.body);
          if (body.includes("grant_type=refresh_token")) {
            resolve();
            return new Promise<Response>((res) => { resolveRefresh = res; });
          }
          expect(body).toContain("code_verifier=");
          return Response.json({ access_token: "private-test-token", refresh_token: "private-test-refresh", expires_in: 1 });
        });
        vi.stubGlobal("fetch", exchange);
      });

      const vault = new OAuthVault(storage.sql, env({ GOOGLE_OAUTH_CLIENT_ID: "testing" }));
      const started = await vault.start("gemini", "actor-a");
      expect(started.mode).toBe("redirect");
      const query = new URL(started.authorizationUrl).searchParams;
      expect(query.get("code_challenge_method")).toBe("S256");
      expect(started.authorizationUrl).not.toContain("verifier");
      await expect(vault.callback("gemini", "actor-b", started.state, "code")).rejects.toMatchObject({ status: 403 });
      const connection = await vault.callback("gemini", "actor-a", started.state, "code");
      expect(connection).toMatchObject({ status: "connected", encryptedAtRest: true });
      expect(JSON.stringify(connection)).not.toContain("private-test");
      expect(JSON.stringify(storage.sql.exec("SELECT * FROM oauth_vault").toArray())).not.toContain("private-test");
      await expect(vault.callback("gemini", "actor-a", started.state, "code")).rejects.toMatchObject({ status: 400 });

      // Trigger a refresh (expires_in=1 is inside the 30s refresh window), then disconnect mid-flight.
      const pendingRefresh = vault.credential("gemini");
      await refreshStarted;
      vault.disconnect("gemini");
      resolveRefresh(Response.json({ access_token: "stale-refreshed-token", refresh_token: "private-test-refresh", expires_in: 3600 }));
      await expect(pendingRefresh).resolves.toBeNull();
      expect(vault.connections()).toEqual([]);
    } finally {
      close();
    }
  });

  test("completes loopback PKCE with mode=loopback only on local test-seeded deployments", async () => {
    const { storage, close } = await fixture();
    try {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);
      const vault = new OAuthVault(storage.sql, env({ CLOUD_WEAVE_ENABLE_TEST_SEED: "1" }));
      const started = await vault.start("codex", "actor-a");
      expect(started.mode).toBe("loopback");
      const url = new URL(started.authorizationUrl);
      expect(url.origin + url.pathname).toBe("http://127.0.0.1:8787/api/oauth/codex/loopback/authorize");
      expect(url.searchParams.get("client_id")).toBe(LOOPBACK_CLIENT_ID);
      const grant = loopbackAuthorize(Object.fromEntries(url.searchParams));
      expect(grant.state).toBe(started.state);
      const connection = await vault.callback("codex", "actor-a", started.state, grant.code);
      expect(connection).toMatchObject({ status: "connected", authMode: "oauth_pkce", accountLabel: "codex@loopback.local", encryptedAtRest: true });
      expect(fetchSpy).not.toHaveBeenCalled();

      const second = await vault.start("codex", "actor-a");
      const forged = loopbackAuthorize({ ...Object.fromEntries(new URL(second.authorizationUrl).searchParams), code_challenge: "A".repeat(43) });
      await expect(vault.callback("codex", "actor-a", second.state, forged.code)).rejects.toMatchObject({ status: 502 });

      await expect(new OAuthVault(storage.sql, env()).start("gemini", "actor-a")).rejects.toMatchObject({ status: 503 });
      await expect(new OAuthVault(storage.sql, env({ APP_ORIGIN: "https://weave.example.org", CLOUD_WEAVE_ENABLE_TEST_SEED: "1" }))
        .start("codex", "actor-a")).rejects.toMatchObject({ status: 503 });
      expect(() => loopbackAuthorize({ ...Object.fromEntries(url.searchParams), client_id: "someone-else" })).toThrow();
    } finally {
      close();
    }
  });
});

describe("ToolCatalog", () => {
  test("ranks SQLite embeddings, syncs and prunes stale MCP tools, protects against 409 collisions, and enforces invokeExternal policy", async () => {
    const { storage, close } = await fixture();
    try {
      let listedTools = [
        { name: "Read Ticket", description: "Read support ticket", inputSchema: { type: "object" } },
        { name: "Close Ticket", description: "Close support ticket", inputSchema: { type: "object" } },
      ];
      const request = vi.fn(async (_url: string, input: RequestInit) => {
        if (input.method === "DELETE") return new Response(null, { status: 204 });
        const payload = JSON.parse(String(input.body)) as { method: string; id?: number };
        const response = (result: unknown) => Response.json({ jsonrpc: "2.0", id: payload.id, result });
        if (payload.method === "initialize") return response({ protocolVersion: "2025-06-18" });
        if (payload.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (payload.method === "tools/list") return response({ tools: listedTools });
        return response({ content: [{ type: "text", text: "ticket details" }] });
      });
      vi.stubGlobal("fetch", request);

      const catalog = new ToolCatalog(
        storage.sql,
        env({
          CLOUD_WEAVE_MCP_SERVERS: JSON.stringify({
            support: { source: "cloud_saas", url: "https://support.example.org/mcp", readOnlyTools: ["Read Ticket"] },
          }),
        }),
        storage.transactionSync,
      );

      await catalog.registerCustom({ name: "docs.search", description: "read docs from knowledge base", source: "edge", riskLevel: "low", inputSchema: true });
      await expect(catalog.registerCustom({
        name: "fs.read",
        description: "device tool",
        source: "device",
        riskLevel: "low",
        inputSchema: true,
      })).rejects.toMatchObject({ status: 403 });

      const synced = await catalog.syncMcpNamespace("support");
      expect(synced.map(({ name, riskLevel }) => [name, riskLevel])).toEqual([
        ["support.read_ticket", "low"],
        ["support.close_ticket", "high"],
      ]);

      // Custom tool cannot collide with an MCP-managed route.
      await expect(catalog.registerCustom({
        name: "support.read_ticket",
        description: "shadow",
        source: "edge",
        riskLevel: "low",
        inputSchema: true,
      })).rejects.toMatchObject({ status: 409 });

      // invokeExternal enforces approval and read-only policy.
      await expect(catalog.invokeExternal(
        { invocationId: "i1", toolName: "support.close_ticket", arguments: {} },
        { requireApproval: true, mayInvokeHighRisk: false },
      )).rejects.toMatchObject({ status: 403 });
      await expect(catalog.invokeExternal(
        { invocationId: "i2", toolName: "support.close_ticket", arguments: {} },
        { requireApproval: false, mayInvokeHighRisk: false },
      )).rejects.toMatchObject({ status: 403 });
      await expect(catalog.invokeExternal(
        { invocationId: "i3", toolName: "support.read_ticket", arguments: {} },
        { requireApproval: false, mayInvokeHighRisk: false },
      )).resolves.toEqual({ content: [{ type: "text", text: "ticket details" }] });
      await expect(catalog.invokeExternal(
        { invocationId: "i4", toolName: "support.missing", arguments: {} },
        { requireApproval: false, mayInvokeHighRisk: true },
      )).rejects.toMatchObject({ status: 404 });

      // Re-syncing with fewer tools prunes stale tools & routes atomically.
      listedTools = [{ name: "Read Ticket", description: "Read support ticket", inputSchema: { type: "object" } }];
      await catalog.syncMcpNamespace("support");
      const results = await catalog.search("ticket", 10);
      expect(results.map(({ tool }) => tool.name)).toContain("support.read_ticket");
      expect(results.map(({ tool }) => tool.name)).not.toContain("support.close_ticket");
      await expect(catalog.invokeExternal(
        { invocationId: "i5", toolName: "support.close_ticket", arguments: {} },
        { requireApproval: false, mayInvokeHighRisk: true },
      )).rejects.toMatchObject({ status: 404 });
    } finally {
      close();
    }
  });
});
