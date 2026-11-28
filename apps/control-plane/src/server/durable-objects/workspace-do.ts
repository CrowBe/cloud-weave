import { DurableObject } from "cloudflare:workers";
import {
  BootstrapPayloadSchema, CapabilityLeaseRequestSchema, CapabilityLeaseSchema, createDefaultProviderConnections,
  DEFAULT_LEASE_AUDIENCE, DEFAULT_LEASE_ISSUER, DEFAULT_ROUTING_POLICY, DeviceNodeRecordSchema,
  DeviceRegistrationResponseSchema, deviceToolCatalog, evaluateMemberMutation, exportPublicKeyBase64Url,
  generateEd25519KeyPair, IamAuditLogSchema, importPublicKeyBase64Url, issueCapabilityLease, LintRepairEntrySchema,
  LintRepairRecordSchema, RoutingPolicySchema, stripLeaseToken, TraceSpanSchema, verifyCapabilityLeaseEnvelope,
  WorkspaceMemberSchema,
} from "@cloud-weave/protocol";
import { createDemoNodeRecord, DEMO_NODES } from "@cloud-weave/protocol/demo";
import type {
  BootstrapPayload, CapabilityLease, CapabilityLeaseRequest, DeviceGrantScope, DeviceNodeRecord,
  DeviceRegistrationResponse, FleetLeaseRequest, IamAuditLog, LintRepairEntry, LintRepairRecord, OAuthProvider,
  OAuthStart, ProviderConnection, ProviderId, PublicCapabilityLease, RoutingPolicy, ToolDescriptor, ToolInvokeRequest,
  TraceFilter, TraceSpan, WorkspaceMember,
} from "@cloud-weave/protocol";
import { z } from "zod";
import { ApiError, rows } from "../storage.js";
import { resolveRuntimeMode } from "../void-bindings.js";
import type { Actor, ControlPlaneEnv } from "../void-bindings.js";
import { applyMigrations } from "./migrations.js";
import { OAuthVault } from "./oauth-vault.js";
import { ToolCatalog } from "./tool-catalog.js";
import type { CustomToolInput } from "./tool-catalog.js";

const migrations = [{
  version: 1,
  sql: `
    CREATE TABLE workspace_members (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE iam_audit_logs (id TEXT PRIMARY KEY, at INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE devices (id TEXT PRIMARY KEY, data TEXT NOT NULL, registered_by TEXT);
    CREATE TABLE device_grants (device_id TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY (device_id, scope));
    CREATE TABLE lease_requests (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE capability_leases (id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, device_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE oauth_vault (provider TEXT PRIMARY KEY, encrypted TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE oauth_pkce_states (state TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, encrypted TEXT NOT NULL);
    CREATE TABLE routing_policies (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE tools (id TEXT PRIMARY KEY, data TEXT NOT NULL, embedding TEXT NOT NULL, indexed INTEGER NOT NULL);
    CREATE TABLE trace_spans (trace_id TEXT NOT NULL, span_id TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(trace_id, span_id));
    CREATE TABLE lint_repairs (id TEXT PRIMARY KEY, trace_id TEXT, span_id TEXT, data TEXT NOT NULL);
    CREATE TABLE signing_keys (id INTEGER PRIMARY KEY CHECK(id = 1), public_key TEXT NOT NULL, private_key BLOB NOT NULL);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, created_at INTEGER NOT NULL, title TEXT NOT NULL);
    CREATE INDEX audit_time ON iam_audit_logs (at);
    CREATE INDEX trace_time ON trace_spans (at);
    CREATE INDEX leases_device ON capability_leases (device_id);
    CREATE INDEX repair_span ON lint_repairs (trace_id, span_id);
  `,
}, {
  version: 2,
  sql: "CREATE TABLE mcp_tool_routes (name TEXT PRIMARY KEY, namespace TEXT NOT NULL, remote_name TEXT NOT NULL)",
}, {
  version: 3,
  sql: "ALTER TABLE lease_requests ADD COLUMN session_id TEXT",
}, {
  version: 4,
  sql: "CREATE TABLE oauth_generations (provider TEXT PRIMARY KEY, generation INTEGER NOT NULL)",
}];

const ALL_SCOPES: readonly DeviceGrantScope[] = ["device:inference", "device:exec", "device:admin"];
const leaseRequestStatus = z.enum(["pending", "approved", "denied"]);
const DEMO_SESSION_ID = "8c80d41e-c745-4d7a-8cb1-0c76f2cc230a";

export class WorkspaceDO extends DurableObject<ControlPlaneEnv> {
  private readonly sql: SqlStorage;
  private readonly vault: OAuthVault;
  private readonly catalog: ToolCatalog;
  private signing?: Promise<{ publicKey: string; privateKey: CryptoKey }>;

  constructor(ctx: DurableObjectState, env: ControlPlaneEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    applyMigrations(this.sql, migrations, (apply) => ctx.storage.transactionSync(apply));
    this.vault = new OAuthVault(this.sql, env);
    this.catalog = new ToolCatalog(this.sql, env, (apply) => ctx.storage.transactionSync(apply));
  }

  private async loadSigningKey() {
    const [row] = this.sql.exec<{ public_key: string; private_key: ArrayBuffer }>(
      "SELECT public_key, private_key FROM signing_keys WHERE id = 1",
    ).toArray();
    if (row) {
      return {
        publicKey: row.public_key,
        privateKey: await crypto.subtle.importKey("pkcs8", row.private_key, "Ed25519", false, ["sign"]),
      };
    }
    const { publicKey, privateKey } = await generateEd25519KeyPair();
    const publicEncoded = await exportPublicKeyBase64Url(publicKey);
    this.sql.exec("INSERT INTO signing_keys VALUES (1, ?, ?)", publicEncoded, await crypto.subtle.exportKey("pkcs8", privateKey));
    return { publicKey: publicEncoded, privateKey };
  }

  private keys() {
    this.signing ??= this.loadSigningKey().catch((error: unknown) => {
      this.signing = undefined;
      throw error;
    });
    return this.signing;
  }

  async publicKey(): Promise<string> {
    return (await this.keys()).publicKey;
  }

  listMembers(): WorkspaceMember[] {
    const members = rows(this.sql, WorkspaceMemberSchema, "SELECT data FROM workspace_members ORDER BY id");
    const configured = this.env.CLOUD_WEAVE_OWNER_ID;
    if (configured && !members.some((member) => member.userId === configured)) {
      members.push({ userId: configured, role: "owner" });
    }
    return members;
  }

  getMember(id: string): WorkspaceMember | null {
    if (id === this.env.CLOUD_WEAVE_OWNER_ID) return { userId: id, role: "owner" };
    return rows(this.sql, WorkspaceMemberSchema, "SELECT data FROM workspace_members WHERE id = ?", id)[0] ?? null;
  }

  changeMember(actor: Actor, member: WorkspaceMember | string): boolean {
    const mutation = typeof member === "string"
      ? { kind: "remove" as const, userId: member }
      : { kind: "upsert" as const, member: WorkspaceMemberSchema.parse(member) };
    const result = evaluateMemberMutation(
      { id: actor.id, role: actor.role },
      this.listMembers(),
      mutation,
      { protectedOwnerId: this.env.CLOUD_WEAVE_OWNER_ID },
    );
    this.appendAudit(result.audit);
    if (!result.allowed) return false;
    if (mutation.kind === "remove") {
      this.sql.exec("DELETE FROM workspace_members WHERE id = ?", mutation.userId);
    } else {
      this.sql.exec("INSERT OR REPLACE INTO workspace_members VALUES (?, ?)", mutation.member.userId, JSON.stringify(mutation.member));
    }
    return true;
  }

  appendAudit(entry: IamAuditLog): void {
    const value = IamAuditLogSchema.parse(entry);
    this.sql.exec("INSERT OR IGNORE INTO iam_audit_logs VALUES (?, ?, ?)", value.id, value.timestampMs, JSON.stringify(value));
  }

  listAudit(filter: { actorId?: string; permission?: string; outcome?: string; fromMs?: number; toMs?: number } = {}) {
    const where: string[] = [];
    const values: SqlStorageValue[] = [];
    for (const [field, value] of Object.entries(filter)) {
      if (value === undefined) continue;
      const clause = {
        actorId: "json_extract(data, '$.actorId') = ?",
        permission: "json_extract(data, '$.permission') = ?",
        outcome: "json_extract(data, '$.outcome') = ?",
        fromMs: "at >= ?",
        toMs: "at <= ?",
      }[field];
      if (clause) {
        where.push(clause);
        values.push(value);
      }
    }
    return rows(
      this.sql,
      IamAuditLogSchema,
      `SELECT data FROM iam_audit_logs ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY at DESC, id LIMIT 500`,
      ...values,
    );
  }

  getDevice(id: string): DeviceNodeRecord | null {
    const device = rows(this.sql, DeviceNodeRecordSchema, "SELECT data FROM devices WHERE id = ?", id)[0];
    if (!device) return null;
    const grants = this.sql.exec<{ scope: DeviceGrantScope }>(
      "SELECT scope FROM device_grants WHERE device_id = ? ORDER BY scope",
      id,
    ).toArray().map(({ scope }) => scope);
    return { ...device, grants };
  }

  private async hydrateDevice(node: DeviceNodeRecord): Promise<DeviceNodeRecord> {
    if (!node.publicKey || !this.env.DEVICE_NODE_DO) return node;
    try {
      const snapshot = await this.env.DEVICE_NODE_DO.getByName(node.id).getSnapshot();
      return { ...node, ...snapshot, hardware: snapshot.hardware ?? node.hardware };
    } catch {
      return node;
    }
  }

  async getDeviceLive(id: string): Promise<DeviceNodeRecord | null> {
    const node = this.getDevice(id);
    return node ? this.hydrateDevice(node) : null;
  }

  async registerDevice(
    input: { id: string; name: string; publicKey: string; actorId: string; mock?: boolean },
  ): Promise<DeviceRegistrationResponse> {
    try {
      await importPublicKeyBase64Url(input.publicKey);
    } catch {
      throw new ApiError(400, "Invalid Ed25519 public key");
    }
    const previous = this.getDevice(input.id);
    const [owner] = this.sql.exec<{ registered_by: string | null }>(
      "SELECT registered_by FROM devices WHERE id = ?",
      input.id,
    ).toArray();
    if (previous?.publicKey && (previous.publicKey !== input.publicKey || owner?.registered_by !== input.actorId)) {
      throw new ApiError(409, "Device ID is already assigned to a registered key");
    }
    const mock = Boolean(input.mock && resolveRuntimeMode(this.env).testSeed);
    const node: DeviceNodeRecord = {
      id: input.id,
      name: input.name,
      status: "offline",
      lastHeartbeatAtMs: previous?.lastHeartbeatAtMs ?? null,
      hardware: previous?.hardware ?? null,
      grants: [],
      publicKey: input.publicKey,
    };
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT OR REPLACE INTO devices VALUES (?, ?, ?)", node.id, JSON.stringify(node), input.actorId);
      if (!previous?.publicKey) {
        this.sql.exec("DELETE FROM device_grants WHERE device_id = ?", node.id);
        for (const scope of mock ? ALL_SCOPES : (["device:inference"] as const)) {
          this.sql.exec("INSERT OR IGNORE INTO device_grants VALUES (?, ?)", node.id, scope);
        }
      }
    });
    await this.catalog.syncDeviceTools(node.id);
    return DeviceRegistrationResponseSchema.parse({
      node: this.getDevice(node.id),
      workspacePublicKey: await this.publicKey(),
      issuer: DEFAULT_LEASE_ISSUER,
      audience: DEFAULT_LEASE_AUDIENCE,
    });
  }

  async listDevices(): Promise<DeviceNodeRecord[]> {
    const devices = rows(this.sql, DeviceNodeRecordSchema, "SELECT data FROM devices ORDER BY id");
    return Promise.all(devices.map((record) => this.hydrateDevice(this.getDevice(record.id) ?? record)));
  }

  private async notifyRevocations(leases: readonly { id: string; deviceId: string }[]): Promise<void> {
    if (!leases.length || !this.env.DEVICE_NODE_DO) return;
    const byDevice = Map.groupBy(leases, (lease) => lease.deviceId);
    await Promise.allSettled([...byDevice].map(([deviceId, entries]) =>
      this.env.DEVICE_NODE_DO.getByName(deviceId).revokeLeases(entries.map((lease) => lease.id))));
  }

  private scheduleApprovalResume(requestId: string): void {
    const [target] = this.sql.exec<{ session_id: string | null; actor_id: string }>(
      "SELECT session_id, json_extract(data, '$.requestedBy') AS actor_id FROM lease_requests WHERE id = ?",
      requestId,
    ).toArray();
    if (!target?.session_id || !this.env.SESSION_DO) return;
    const task = this.env.SESSION_DO.getByName(target.session_id)
      .resume(target.actor_id, requestId)
      .catch((error: unknown) => {
        console.error("Unable to resume the associated session", error);
      });
    this.ctx.waitUntil?.(task);
  }

  async setGrants(deviceId: string, next: DeviceGrantScope[]): Promise<DeviceNodeRecord> {
    if (!this.getDevice(deviceId)) throw new ApiError(404, "Device not found");
    const revoked = this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM device_grants WHERE device_id = ?", deviceId);
      for (const scope of new Set(next)) this.sql.exec("INSERT INTO device_grants VALUES (?, ?)", deviceId, scope);
      const invalid = this.listLeases(deviceId).filter((lease) =>
        lease.status === "active" && lease.scopes.some((scope) => !next.includes(scope)));
      return invalid.map((lease) => this.revokeLeaseRecord(lease.id));
    });
    await this.notifyRevocations(revoked);
    const updated = await this.getDeviceLive(deviceId);
    if (!updated) throw new ApiError(404, "Device not found");
    return updated;
  }

  requestLease(input: Omit<CapabilityLeaseRequest, "id" | "requestedAtMs">, sessionId?: string): CapabilityLeaseRequest {
    const node = this.getDevice(input.deviceId);
    if (!node?.publicKey) throw new ApiError(404, "Registered device not found");
    if (input.scopes.some((scope) => !node.grants.includes(scope))) {
      throw new ApiError(403, "Device has not granted the requested scope");
    }
    if (input.durationMs < 1000 || input.durationMs > 3_600_000) {
      throw new ApiError(400, "Lease duration must be between 1 second and 1 hour");
    }
    const request = CapabilityLeaseRequestSchema.parse({
      ...input,
      scopes: [...new Set(input.scopes)],
      id: crypto.randomUUID(),
      requestedAtMs: Date.now(),
    });
    this.sql.exec(
      "INSERT INTO lease_requests (id, device_id, status, data, session_id) VALUES (?, ?, 'pending', ?, ?)",
      request.id,
      request.deviceId,
      JSON.stringify(request),
      sessionId ?? null,
    );
    return request;
  }

  listRequests(): FleetLeaseRequest[] {
    return this.sql.exec<{ status: string; data: string }>(
      "SELECT status, data FROM lease_requests ORDER BY rowid DESC LIMIT 500",
    ).toArray().map(({ status, data }) => ({
      status: leaseRequestStatus.parse(status),
      request: CapabilityLeaseRequestSchema.parse(JSON.parse(data)),
    }));
  }

  getRequest(id: string): FleetLeaseRequest | null {
    const [row] = this.sql.exec<{ status: string; data: string }>(
      "SELECT status, data FROM lease_requests WHERE id = ?",
      id,
    ).toArray();
    return row ? { status: leaseRequestStatus.parse(row.status), request: CapabilityLeaseRequestSchema.parse(JSON.parse(row.data)) } : null;
  }

  async approveLease(id: string): Promise<CapabilityLease> {
    const pending = this.getRequest(id);
    if (!pending) throw new ApiError(404, "Lease request not found");
    if (pending.status !== "pending") throw new ApiError(409, "Lease request is already resolved");
    const { request } = pending;
    const { privateKey } = await this.keys();
    const { lease } = await issueCapabilityLease(privateKey, request, {
      issuer: DEFAULT_LEASE_ISSUER,
      audience: DEFAULT_LEASE_AUDIENCE,
    });
    const saved = this.ctx.storage.transactionSync(() => {
      const node = this.getDevice(request.deviceId);
      if (request.scopes.some((scope) => !node?.grants.includes(scope))) {
        throw new ApiError(403, "Device grant no longer permits approval");
      }
      const result = this.sql.exec("UPDATE lease_requests SET status = 'approved' WHERE id = ? AND status = 'pending'", id);
      if (!result.rowsWritten) throw new ApiError(409, "Lease request is already resolved");
      this.sql.exec("INSERT INTO capability_leases VALUES (?, ?, ?, ?)", lease.id, id, request.deviceId, JSON.stringify(lease));
      return lease;
    });
    this.scheduleApprovalResume(id);
    return saved;
  }

  denyLease(id: string): FleetLeaseRequest {
    const entry = this.getRequest(id);
    if (!entry) throw new ApiError(404, "Lease request not found");
    const update = this.sql.exec("UPDATE lease_requests SET status = 'denied' WHERE id = ? AND status = 'pending'", id);
    if (!update.rowsWritten) throw new ApiError(409, "Lease request is already resolved");
    this.scheduleApprovalResume(id);
    return { ...entry, status: "denied" };
  }

  private listLeases(deviceId?: string): CapabilityLease[] {
    const query = deviceId ? "WHERE device_id = ?" : "";
    const now = Date.now();
    return rows(
      this.sql,
      CapabilityLeaseSchema,
      `SELECT data FROM capability_leases ${query} ORDER BY rowid DESC`,
      ...(deviceId ? [deviceId] : []),
    ).map((lease): CapabilityLease => lease.status === "active" && now >= lease.expiresAtMs ? { ...lease, status: "expired" } : lease);
  }

  getLeases(deviceId?: string): PublicCapabilityLease[] {
    return this.listLeases(deviceId).map(stripLeaseToken);
  }

  findActiveLease(actorId: string, deviceId: string, scope: DeviceGrantScope, requestId?: string): CapabilityLease | null {
    return this.listLeases(deviceId).find((lease) =>
      lease.status === "active" &&
      lease.scopes.includes(scope) &&
      (requestId === undefined || lease.requestId === requestId) &&
      this.getRequest(lease.requestId)?.request.requestedBy === actorId,
    ) ?? null;
  }

  async authorizeLease(jwt: string, deviceId: string, scope?: DeviceGrantScope): Promise<PublicCapabilityLease> {
    const key = await importPublicKeyBase64Url(await this.publicKey());
    const find = () => this.listLeases(deviceId).find((value) => value.status === "active" && value.token === jwt);
    const candidate = find();
    if (!candidate) throw new ApiError(403, "Lease is no longer active");
    await verifyCapabilityLeaseEnvelope(key, candidate, jwt, {
      issuer: DEFAULT_LEASE_ISSUER,
      audience: DEFAULT_LEASE_AUDIENCE,
      deviceId,
      scope: scope ?? candidate.scopes,
    });
    if (!find()) throw new ApiError(403, "Lease is no longer active");
    return stripLeaseToken(candidate);
  }

  private revokeLeaseRecord(id: string): PublicCapabilityLease {
    const current = rows(this.sql, CapabilityLeaseSchema, "SELECT data FROM capability_leases WHERE id = ?", id)[0];
    if (!current) throw new ApiError(404, "Lease not found");
    const revoked = stripLeaseToken({ ...current, status: "revoked" });
    this.sql.exec("UPDATE capability_leases SET data = ? WHERE id = ?", JSON.stringify(revoked), id);
    return revoked;
  }

  async revokeLease(id: string): Promise<PublicCapabilityLease> {
    const revoked = this.revokeLeaseRecord(id);
    await this.notifyRevocations([revoked]);
    return revoked;
  }

  async revokeAll(deviceId?: string): Promise<PublicCapabilityLease[]> {
    if (deviceId && !this.getDevice(deviceId)) throw new ApiError(404, "Device not found");
    const revoked = this.ctx.storage.transactionSync(() =>
      this.listLeases(deviceId)
        .filter((lease) => lease.status === "active")
        .map((lease) => this.revokeLeaseRecord(lease.id)));
    await this.notifyRevocations(revoked);
    return revoked;
  }

  addTool(input: CustomToolInput): Promise<ToolDescriptor> {
    return this.catalog.registerCustom(input);
  }

  syncMcpTools(namespace: string): Promise<ToolDescriptor[]> {
    return this.catalog.syncMcpNamespace(namespace);
  }

  invokeExternalTool(request: ToolInvokeRequest, requireApproval: boolean) {
    return this.catalog.invokeExternal(request, {
      requireApproval,
      mayInvokeHighRisk: this.getRoutingPolicy().guardrailApprovalThreshold === "critical",
    });
  }

  searchTools(query: string, limit = 12) {
    return this.catalog.search(query, limit);
  }

  getRoutingPolicy(): RoutingPolicy {
    return rows(this.sql, RoutingPolicySchema, "SELECT data FROM routing_policies WHERE id = 'default'")[0] ??
      DEFAULT_ROUTING_POLICY;
  }

  saveRoutingPolicy(input: RoutingPolicy): RoutingPolicy {
    const policy = RoutingPolicySchema.parse(input);
    this.sql.exec("INSERT OR REPLACE INTO routing_policies VALUES ('default', ?)", JSON.stringify(policy));
    return policy;
  }

  patchRoutingPolicy(patch: Partial<RoutingPolicy>): RoutingPolicy {
    return this.saveRoutingPolicy({ ...this.getRoutingPolicy(), ...patch });
  }

  resetRoutingPolicy(): RoutingPolicy {
    this.sql.exec("DELETE FROM routing_policies WHERE id = 'default'");
    return this.getRoutingPolicy();
  }

  oauthStart(provider: OAuthProvider, actorId: string): Promise<OAuthStart> {
    return this.vault.start(provider, actorId);
  }

  oauthCallback(provider: OAuthProvider, actorId: string, state: string, code: string) {
    return this.vault.callback(provider, actorId, state, code);
  }

  oauthDisconnect(provider: OAuthProvider) {
    this.vault.disconnect(provider);
  }

  inferenceCredential(provider: OAuthProvider) {
    return this.vault.credential(provider);
  }

  async listProviders(fleet?: DeviceNodeRecord[]): Promise<ProviderConnection[]> {
    const connections = this.vault.connections();
    const nodes = fleet ?? await this.listDevices();
    return Object.values(createDefaultProviderConnections()).map((connection): ProviderConnection => {
      const stored = connections.find((item) => item.providerId === connection.providerId);
      if (stored) return stored;
      const connected = (connection.providerId === "workers_ai" && Boolean(this.env.AI)) ||
        (connection.providerId === "local_node" && nodes.some((node) => node.status === "online")) ||
        (connection.providerId === "gemini" && nodes.some((node) => node.status === "online" && node.hardware?.localClis.includes("gemini")));
      return {
        ...connection,
        status: connected ? "connected" : "disconnected",
        authMode: connected && connection.providerId === "gemini" ? "device" : connection.authMode,
      };
    });
  }

  async testProvider(provider: ProviderId) {
    const connection = (await this.listProviders()).find((item) => item.providerId === provider);
    if (!connection || connection.status !== "connected") throw new ApiError(409, "Provider is disconnected");
    if (!resolveRuntimeMode(this.env).mockInference) {
      if ((provider === "codex" || provider === "gemini") && connection.authMode === "oauth_pkce") {
        if (!await this.vault.credential(provider)) throw new ApiError(409, "OAuth credentials have expired");
      } else if (provider === "workers_ai" && this.env.AI) {
        try {
          await this.env.AI.run(
            "@cf/meta/llama-3.2-3b-instruct",
            { prompt: "OK", max_tokens: 1 },
            this.env.AI_GATEWAY_ID ? { gateway: { id: this.env.AI_GATEWAY_ID } } : undefined,
          );
        } catch {
          throw new ApiError(502, "Workers AI validation failed");
        }
      }
    }
    return { ...connection, lastValidatedAt: new Date().toISOString() };
  }

  ingestSpan(input: TraceSpan): void {
    const span = TraceSpanSchema.parse(input);
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT OR REPLACE INTO trace_spans VALUES (?, ?, ?, ?)", span.traceId, span.spanId, span.startTimeMs, JSON.stringify(span));
      this.sql.exec("DELETE FROM lint_repairs WHERE trace_id = ? AND span_id = ?", span.traceId, span.spanId);
      for (const repair of span.lintRepairs) this.ingestRepair(repair, span.traceId, span.spanId);
    });
  }

  ingestRepair(input: LintRepairRecord, traceId?: string, spanId?: string): void {
    const repair = LintRepairRecordSchema.parse(input);
    this.sql.exec("INSERT OR REPLACE INTO lint_repairs VALUES (?, ?, ?, ?)", repair.id, traceId ?? null, spanId ?? null, JSON.stringify(repair));
  }

  queryTraces(filter: TraceFilter = {}): TraceSpan[] {
    const values: SqlStorageValue[] = [];
    const clauses: string[] = [];
    const fields = {
      traceId: "trace_id = ?",
      fromMs: "json_extract(data, '$.endTimeMs') >= ?",
      toMs: "at <= ?",
      service: "json_extract(data, '$.service') = ?",
      status: "json_extract(data, '$.status') = ?",
      nodeId: "json_extract(data, '$.nodeId') = ?",
      provider: "json_extract(data, '$.provider') = ?",
      model: "json_extract(data, '$.model') = ?",
    };
    for (const [key, clause] of Object.entries(fields)) {
      const value = filter[key as keyof typeof fields];
      if (value === undefined) continue;
      clauses.push(clause);
      values.push(value);
    }
    const trimmedQuery = filter.query?.trim();
    if (trimmedQuery) {
      clauses.push("instr(lower(json_extract(data, '$.name') || ' ' || json_extract(data, '$.service') || ' ' || trace_id || ' ' || span_id), lower(?)) > 0");
      values.push(trimmedQuery);
    }
    if (filter.repairedOnly) {
      clauses.push("json_array_length(json_extract(data, '$.lintRepairs')) > 0");
    }
    return rows(
      this.sql,
      TraceSpanSchema,
      `SELECT data FROM trace_spans ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""} ORDER BY at DESC, span_id LIMIT 500`,
      ...values,
    );
  }

  queryRepairs(filter: { traceId?: string; toolName?: string } = {}): LintRepairEntry[] {
    return this.sql.exec<{ trace_id: string | null; span_id: string | null; data: string }>(
      `SELECT trace_id, span_id, data FROM lint_repairs
       WHERE (? IS NULL OR trace_id = ?) AND (? IS NULL OR json_extract(data, '$.toolName') = ?)
       ORDER BY rowid DESC LIMIT 500`,
      filter.traceId ?? null,
      filter.traceId ?? null,
      filter.toolName ?? null,
      filter.toolName ?? null,
    ).toArray().map(({ trace_id, span_id, data }) => LintRepairEntrySchema.parse({
      ...(trace_id ? { traceId: trace_id } : {}),
      ...(span_id ? { spanId: span_id } : {}),
      repair: LintRepairRecordSchema.parse(JSON.parse(data)),
    }));
  }

  addSession(id: string, actorId: string, title: string) {
    this.sql.exec("INSERT INTO sessions VALUES (?, ?, ?, ?)", id, actorId, Date.now(), title);
    return { id, title };
  }

  listSessions(actorId: string) {
    return this.sql.exec<{ id: string; title: string; createdAtMs: number }>(
      "SELECT id, title, created_at AS createdAtMs FROM sessions WHERE actor_id = ? ORDER BY created_at DESC",
      actorId,
    ).toArray();
  }

  ownsSession(id: string, actorId: string): boolean {
    return this.sql.exec("SELECT id FROM sessions WHERE id = ? AND actor_id = ?", id, actorId).toArray().length > 0;
  }

  async bootstrap(actor: Actor): Promise<BootstrapPayload> {
    const mode = resolveRuntimeMode(this.env);
    const nodes = await this.listDevices();
    const connections = await this.listProviders(nodes);
    const routingPolicy = this.getRoutingPolicy();
    const defaults = createDefaultProviderConnections();
    const entries = {
      codex: { connection: defaults.codex },
      gemini: { connection: defaults.gemini },
      workers_ai: { connection: defaults.workers_ai },
      local_node: { connection: defaults.local_node },
    };
    for (const connection of connections) {
      entries[connection.providerId] = { connection };
    }
    const sessions = await Promise.all(
      this.listSessions(actor.id).map(({ id }) => this.env.SESSION_DO.getByName(id).snapshot(id)),
    );
    return BootstrapPayloadSchema.parse({
      serverTimeMs: Date.now(),
      capabilities: { local: mode.local, testSeed: mode.testSeed },
      iam: {
        activeUserId: actor.id,
        activeRole: actor.role,
        members: this.listMembers(),
        auditLog: this.listAudit(),
      },
      fleet: {
        nodes,
        requests: this.listRequests(),
        leases: this.getLeases(),
      },
      providers: {
        entries,
        routingPolicy,
      },
      console: {
        activeSessionId: sessions[0]?.id ?? null,
        sessions,
      },
      traces: {
        spans: this.queryTraces(),
      },
    });
  }

  async seedDemoFixture(
    nowMs: number,
    actor: Actor = { id: "demo-owner", role: "owner" },
    reset = false,
  ): Promise<BootstrapPayload> {
    if (!resolveRuntimeMode(this.env).testSeed) throw new ApiError(404, "Route not found");
    if (reset) {
      const existingDevices = await this.listDevices();
      const liveDeviceIds = new Set(
        existingDevices.filter((device) => device.status === "online" && Boolean(device.publicKey)).map((device) => device.id),
      );
      const activeLeases = this.listLeases().filter((lease) => lease.status === "active");
      this.ctx.storage.transactionSync(() => {
        for (const table of [
          "iam_audit_logs",
          "capability_leases",
          "lease_requests",
          "oauth_vault",
          "oauth_pkce_states",
          "routing_policies",
          "sessions",
          "trace_spans",
          "lint_repairs",
        ]) {
          this.sql.exec(`DELETE FROM ${table}`);
        }
        for (const provider of ["codex", "gemini"] as const) {
          this.sql.exec(
            "INSERT INTO oauth_generations VALUES (?, 1) ON CONFLICT(provider) DO UPDATE SET generation = generation + 1",
            provider,
          );
        }
        for (const device of existingDevices) {
          if (!liveDeviceIds.has(device.id)) {
            this.sql.exec("DELETE FROM device_grants WHERE device_id = ?", device.id);
            this.sql.exec("DELETE FROM devices WHERE id = ?", device.id);
          }
        }
        this.catalog.pruneStaleForReset(liveDeviceIds);
      });
      await this.notifyRevocations(activeLeases);
    }

    const joinedAt = new Date(nowMs).toISOString();
    for (const member of [
      { userId: actor.id, role: "owner", displayName: "Demo owner", joinedAt },
      { userId: "demo-operator", role: "operator", displayName: "Demo operator", joinedAt },
    ]) {
      this.sql.exec("INSERT OR IGNORE INTO workspace_members VALUES (?, ?)", member.userId, JSON.stringify(WorkspaceMemberSchema.parse(member)));
    }
    for (const spec of DEMO_NODES) {
      const node = createDemoNodeRecord(spec);
      const inserted = this.sql.exec("INSERT OR IGNORE INTO devices VALUES (?, ?, NULL)", node.id, JSON.stringify(node)).rowsWritten;
      if (inserted) {
        for (const scope of ALL_SCOPES) this.sql.exec("INSERT OR IGNORE INTO device_grants VALUES (?, ?)", node.id, scope);
        await this.catalog.syncDeviceTools(node.id, deviceToolCatalog(node.id), { indexRemote: false });
      }
    }
    this.ingestSpan({
      traceId: "demo-trace",
      spanId: "demo-span",
      name: "workspace.seed",
      service: "control-plane",
      kind: "internal",
      status: "ok",
      startTimeMs: nowMs,
      endTimeMs: nowMs,
      durationMs: 0,
      attributes: {},
      lintRepairs: [],
    });
    this.appendAudit({ id: "demo-audit", actorId: actor.id, permission: "workspace:read", outcome: "allowed", timestampMs: nowMs });
    this.sql.exec("INSERT OR IGNORE INTO sessions VALUES (?, ?, ?, ?)", DEMO_SESSION_ID, actor.id, nowMs, "Cloud Weave demo");
    if (this.env.SESSION_DO && this.ownsSession(DEMO_SESSION_ID, actor.id)) {
      await this.env.SESSION_DO.getByName(DEMO_SESSION_ID).seedDemo(DEMO_SESSION_ID, nowMs, reset);
    }
    return this.bootstrap(actor);
  }
}
