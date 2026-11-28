import {
  DeviceGrantScopeSchema, DeviceRegistrationInputSchema, LintRepairRecordSchema, NodeIdSchema, OAuthProviderSchema,
  PermissionSchema, ProviderIdSchema, RoutingPolicySchema, ToolDescriptorSchema, ToolInvokeRequestSchema,
  TraceFilterSchema, TraceSpanSchema, TurnInputSchema, WorkspaceMemberSchema,
} from "@cloud-weave/protocol";
import type { routeAgentRequest } from "agents";
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { loopbackAuthorize } from "./durable-objects/oauth-vault.js";
import { ApiError, parseRpcError } from "./storage.js";
import { requirePermission, verifyAccessServiceToken, voidBindings, workspace, WORKSPACE_ID } from "./void-bindings.js";
import type { VoidEnv } from "./void-bindings.js";

const id = z.string().min(1).max(128);
const scopes = z.array(DeviceGrantScopeSchema).max(3);
const grantRequest = z.object({
  deviceId: NodeIdSchema.optional(),
  scopes: scopes.min(1),
  durationMs: z.number().int().min(1000).max(3_600_000).default(300_000),
  reason: z.string().max(2000).optional(),
});
const requestRef = z.object({ deviceId: NodeIdSchema.optional() });
const timestamp = z.coerce.number().nonnegative().optional();
const auditFilter = z.object({
  actorId: id.optional(),
  permission: PermissionSchema.optional(),
  outcome: z.enum(["allowed", "denied"]).optional(),
  fromMs: timestamp,
  toMs: timestamp,
});
const traceFilter = TraceFilterSchema.extend({
  fromMs: timestamp,
  toMs: timestamp,
  repairedOnly: z.stringbool().optional(),
});
const toolRegistration = z.union([
  ToolDescriptorSchema,
  ToolDescriptorSchema.omit({ name: true }).extend({ namespace: id, toolName: id }),
]);
const seedInput = z.object({
  nowMs: z.number().int().min(0).max(8.64e15).default(1_700_000_000_000),
  reset: z.boolean().default(false),
});
type ApiContext = Context<VoidEnv>;

async function body<T>(context: ApiContext, schema: z.ZodType<T>, fallback?: object) {
  const text = await context.req.text();
  if (text.length > 2_000_000) throw new ApiError(400, "Request body exceeds the size limit");
  if (!text && fallback) return schema.parse(fallback);
  try {
    return schema.parse(JSON.parse(text));
  } catch (error) {
    if (error instanceof SyntaxError) throw new ApiError(400, "Invalid JSON body");
    throw error;
  }
}

function store(context: ApiContext) {
  return workspace(context.env);
}

const read = requirePermission("workspace:read");
const configure = requirePermission("provider:configure", true);
const run = requirePermission("session:run");
const trace = requirePermission("trace:read");
const approve = requirePermission("fleet:approve_lease", true);
const revoke = requirePermission("fleet:revoke_lease", true);

export const app = new Hono<VoidEnv>();

app.get("/api/health", (context) => context.json({ status: "ok" }));
app.use("/api/*", voidBindings);
app.use("/agents/*", voidBindings);

app.get("/api/bootstrap", read, async (context) =>
  context.json(await store(context).bootstrap(context.var.bindings.actor)));

app.post("/api/seed", async (context, next) => {
  if (!context.var.bindings.mode.testSeed) return context.notFound();
  await next();
}, requirePermission("iam:manage"), async (context) => {
  const { nowMs, reset } = await body(context, seedInput, {});
  return context.json(await store(context).seedDemoFixture(nowMs, context.var.bindings.actor, reset));
});

app.get("/api/workspace", read, async (context) =>
  context.json({ id: WORKSPACE_ID, publicKey: await store(context).publicKey() }));
app.get("/api/workspace/members", read, async (context) => context.json(await store(context).listMembers()));
app.put("/api/workspace/members/:id", requirePermission("iam:manage"), async (context) => {
  const member = await body(context, WorkspaceMemberSchema.omit({ userId: true }));
  const value = { ...member, userId: id.parse(context.req.param("id")) };
  if (!await store(context).changeMember(context.var.bindings.actor, value)) throw new ApiError(403, "Member change denied");
  return context.json(value);
});
app.delete("/api/workspace/members/:id", requirePermission("iam:manage"), async (context) => {
  const userId = id.parse(context.req.param("id"));
  if (!await store(context).getMember(userId)) throw new ApiError(404, "Member not found");
  if (!await store(context).changeMember(context.var.bindings.actor, userId)) throw new ApiError(403, "Member change denied");
  return context.body(null, 204);
});

app.get("/api/workspace/tools", read, async (context) => {
  const { query, limit } = z.object({
    query: z.string().max(2000).default(""),
    limit: z.coerce.number().int().min(1).max(50).default(12),
  }).parse(context.req.query());
  return context.json(await store(context).searchTools(query, limit));
});
app.post("/api/workspace/tools", configure, async (context) => {
  const input = await body(context, toolRegistration);
  if (input.source === "device" || input.nodeId !== undefined) {
    throw new ApiError(403, "Device tools are supplied by the harness catalog");
  }
  return context.json(await store(context).addTool(input), 201);
});
app.post("/api/workspace/tools/sync", configure, async (context) => {
  const { namespace } = await body(context, z.object({ namespace: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/) }));
  return context.json(await store(context).syncMcpTools(namespace));
});

app.get("/api/fleet/nodes", read, async (context) => context.json(await store(context).listDevices()));
app.get("/api/fleet/nodes/:nodeId", read, async (context) => {
  const node = await store(context).getDeviceLive(NodeIdSchema.parse(context.req.param("nodeId")));
  if (!node) throw new ApiError(404, "Device not found");
  return context.json(node);
});
app.post("/api/fleet/nodes", requirePermission("device:register", true), async (context) => {
  if (!verifyAccessServiceToken(context.req.raw.headers, context.env)) {
    throw new ApiError(403, "Invalid Cloudflare Access service token");
  }
  const input = await body(context, DeviceRegistrationInputSchema);
  if (input.mock && !context.var.bindings.mode.testSeed) throw new ApiError(403, "Mock registration is disabled");
  return context.json(await store(context).registerDevice({ ...input, actorId: context.var.bindings.actor.id }), 201);
});
app.put("/api/fleet/nodes/:nodeId/grants", revoke, async (context) => {
  const deviceId = NodeIdSchema.parse(context.req.param("nodeId"));
  const input = await body(context, z.object({ scopes }));
  return context.json(await store(context).setGrants(deviceId, input.scopes));
});

async function requestLease(context: ApiContext) {
  const { deviceId: fromBody, ...input } = await body(context, grantRequest);
  const deviceId = NodeIdSchema.parse(context.req.param("nodeId") ?? fromBody);
  return context.json(await store(context).requestLease({
    ...input,
    deviceId,
    requestedBy: context.var.bindings.actor.id,
  }), 201);
}
app.get("/api/fleet/leases", read, async (context) =>
  context.json(await store(context).getLeases(NodeIdSchema.optional().parse(context.req.query("deviceId")))));
app.get("/api/fleet/lease-requests", read, async (context) => context.json(await store(context).listRequests()));
app.post("/api/fleet/leases/request", run, requestLease);
app.post("/api/fleet/nodes/:nodeId/leases/request", run, requestLease);

app.post("/api/fleet/leases/:id/approve", approve, async (context) =>
  context.json(await store(context).approveLease(id.parse(context.req.param("id"))), 201));
app.post("/api/fleet/leases/:id/deny", approve, async (context) =>
  context.json(await store(context).denyLease(id.parse(context.req.param("id")))));
app.post("/api/fleet/leases/:id/revoke", revoke, async (context) =>
  context.json(await store(context).revokeLease(id.parse(context.req.param("id")))));
app.post("/api/fleet/leases/revoke-all", revoke, async (context) => {
  const { deviceId } = await body(context, requestRef, {});
  return context.json(await store(context).revokeAll(deviceId));
});

app.post("/api/fleet/nodes/:nodeId/tools/invoke", run, async (context) => {
  const deviceId = NodeIdSchema.parse(context.req.param("nodeId"));
  const { leaseJwt, request, timeoutMs } = await body(context, z.object({
    leaseJwt: z.string().min(1).max(16384),
    request: ToolInvokeRequestSchema,
    timeoutMs: z.number().int().min(1).max(120_000).default(30_000),
  }));
  if (!(await store(context).getDevice(deviceId))?.publicKey) throw new ApiError(404, "Device not found");
  return context.json((await context.env.DEVICE_NODE_DO.getByName(deviceId).invokeToolDetailed(leaseJwt, request, timeoutMs)).result);
});

app.post("/api/fleet/nodes/:nodeId/inference", run, async (context) => {
  const deviceId = NodeIdSchema.parse(context.req.param("nodeId"));
  const opts = await body(context, z.object({
    leaseJwt: z.string().min(1).max(16_384),
    model: id,
    messages: z.array(z.object({
      role: z.enum(["system", "user", "assistant", "tool"]),
      content: z.string().max(65_536),
    })).min(1).max(50),
  }));
  if (!(await store(context).getDevice(deviceId))?.publicKey) throw new ApiError(404, "Device not found");
  const stream = await context.env.DEVICE_NODE_DO.getByName(deviceId).streamInference({ ...opts, encoding: "ndjson" });
  return context.body(stream, 200, { "content-type": "application/x-ndjson" });
});

app.get("/api/providers", read, async (context) => context.json(await store(context).listProviders()));
app.get("/api/providers/routing-policy", read, async (context) => context.json(await store(context).getRoutingPolicy()));
app.put("/api/providers/routing-policy", configure, async (context) =>
  context.json(await store(context).saveRoutingPolicy(await body(context, RoutingPolicySchema))));
app.patch("/api/providers/routing-policy", configure, async (context) => {
  const patch = await body(context, RoutingPolicySchema.partial());
  return context.json(await store(context).patchRoutingPolicy(patch));
});
app.delete("/api/providers/routing-policy", configure, async (context) =>
  context.json(await store(context).resetRoutingPolicy()));

app.get("/api/providers/:provider", read, async (context) => {
  const providerId = ProviderIdSchema.parse(context.req.param("provider"));
  const connection = (await store(context).listProviders()).find((item) => item.providerId === providerId);
  if (!connection) throw new ApiError(404, "Provider not found");
  return context.json(connection);
});
app.post("/api/providers/:provider/test", configure, async (context) =>
  context.json(await store(context).testProvider(ProviderIdSchema.parse(context.req.param("provider")))));

app.on(["GET", "POST"], "/api/oauth/:provider/start", configure, async (context) =>
  context.json(await store(context).oauthStart(OAuthProviderSchema.parse(context.req.param("provider")), context.var.bindings.actor.id)));
app.get("/api/oauth/:provider/loopback/authorize", async (context, next) => {
  if (!context.var.bindings.mode.testSeed) return context.notFound();
  await next();
}, configure, (context) => {
  OAuthProviderSchema.parse(context.req.param("provider"));
  return context.json(loopbackAuthorize(context.req.query()));
});
app.get("/api/oauth/:provider/callback", configure, async (context) => {
  const { code, state } = z.object({
    code: z.string().min(1).max(4096),
    state: z.base64url().length(43),
  }).parse(context.req.query());
  return context.json(await store(context).oauthCallback(
    OAuthProviderSchema.parse(context.req.param("provider")),
    context.var.bindings.actor.id,
    state,
    code,
  ));
});
app.on(["POST", "DELETE"], "/api/oauth/:provider/disconnect", configure, async (context) => {
  await store(context).oauthDisconnect(OAuthProviderSchema.parse(context.req.param("provider")));
  return context.body(null, 204);
});

app.get("/api/sessions", run, async (context) =>
  context.json(await store(context).listSessions(context.var.bindings.actor.id)));
app.post("/api/sessions", run, async (context) => {
  const { title } = await body(context, z.object({ title: z.string().trim().min(1).max(200).default("New session") }), {});
  return context.json(await store(context).addSession(crypto.randomUUID(), context.var.bindings.actor.id, title), 201);
});

async function session(context: ApiContext) {
  const sessionId = z.uuid().parse(context.req.param("id"));
  if (!await store(context).ownsSession(sessionId, context.var.bindings.actor.id)) throw new ApiError(404, "Session not found");
  return { id: sessionId, stub: context.env.SESSION_DO.getByName(sessionId) };
}
app.get("/api/sessions/:id", run, async (context) => {
  const { id: sessionId, stub } = await session(context);
  return context.json(await stub.snapshot(sessionId));
});
app.post("/api/sessions/:id/turns", run, async (context) => {
  const { id: sessionId, stub } = await session(context);
  const input = await body(context, TurnInputSchema);
  return context.json(await stub.runTurn(sessionId, context.var.bindings.actor.id, input));
});
app.post("/api/sessions/:id/resume", run, async (context) => {
  const { stub } = await session(context);
  const { approvalId } = await body(context, z.object({ approvalId: id.optional() }), {});
  return context.json(await stub.resume(context.var.bindings.actor.id, approvalId));
});

app.get("/api/traces", trace, async (context) =>
  context.json(await store(context).queryTraces(traceFilter.parse(context.req.query()))));
app.get("/api/traces/repairs", trace, async (context) =>
  context.json(await store(context).queryRepairs(z.object({ traceId: id.optional(), toolName: id.optional() }).parse(context.req.query()))));
app.get("/api/traces/audit", trace, async (context) =>
  context.json(await store(context).listAudit(auditFilter.parse(context.req.query()))));
app.post("/api/traces", requirePermission("provider:configure"), async (context) => {
  const spans = await body(context, z.union([TraceSpanSchema, z.array(TraceSpanSchema).min(1).max(100)]));
  const records = Array.isArray(spans) ? spans : [spans];
  for (const span of records) await store(context).ingestSpan(span);
  return context.json({ ingested: records.length }, 201);
});
app.post("/api/traces/repairs", requirePermission("provider:configure"), async (context) => {
  const { repair, traceId, spanId } = await body(
    context,
    z.object({ repair: LintRepairRecordSchema, traceId: id.optional(), spanId: id.optional() }),
  );
  await store(context).ingestRepair(repair, traceId, spanId);
  return context.json({ ingested: 1 }, 201);
});

app.get("/ws/node/:nodeId", (context) => {
  const deviceId = NodeIdSchema.parse(context.req.param("nodeId"));
  if (!verifyAccessServiceToken(context.req.raw.headers, context.env)) {
    throw new ApiError(403, "Invalid Cloudflare Access service token");
  }
  return context.env.DEVICE_NODE_DO.getByName(deviceId).fetch(context.req.raw);
});

export function registerAgentRoutes(route: typeof routeAgentRequest) {
  app.get("/agents/session-do/:id", run, async (context) => {
    await session(context);
    return await route(context.req.raw, context.env) ?? context.notFound();
  });
}

app.notFound(async (context) => {
  const internal = /^\/(api|ws|agents)(\/|$)/.test(context.req.path);
  if (!internal && context.req.method === "GET" && context.env?.ASSETS) return context.env.ASSETS.fetch(context.req.raw);
  return context.json({ error: "Not found" }, 404);
});

app.onError((error, context) => {
  if (error instanceof z.ZodError) return context.json({ error: "Invalid request", issues: error.issues }, 400);
  const apiError = parseRpcError(error);
  if (apiError) return context.json({ error: apiError.message }, apiError.status);
  console.error(error);
  return context.json({ error: "Internal server error" }, 500);
});
