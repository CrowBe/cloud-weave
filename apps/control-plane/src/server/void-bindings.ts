import { decodeBase64Url, hasPermission, RoleSchema } from "@cloud-weave/protocol";
import type { Permission, Role } from "@cloud-weave/protocol";
import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import type { DeviceNodeDO } from "./durable-objects/device-node-do.js";
import type { SessionDO } from "./durable-objects/session-do.js";
import type { WorkspaceDO } from "./durable-objects/workspace-do.js";
import { ApiError } from "./storage.js";

export const WORKSPACE_ID = "default";

// Worker RPC transports these JSON-serializable protocol values and streams.
type Namespace<T> = Omit<DurableObjectNamespace, "getByName"> & { getByName(name: string): T };

export interface ControlPlaneEnv {
  WORKSPACE_DO: Namespace<WorkspaceDO>;
  DEVICE_NODE_DO: Namespace<DeviceNodeDO>;
  SESSION_DO: Namespace<SessionDO>;
  AI?: Ai;
  TOOL_VECTOR_INDEX?: Vectorize;
  AI_GATEWAY_ID?: string;
  APP_ORIGIN?: string;
  ASSETS?: Fetcher;
  CLOUD_WEAVE_MOCK_INFERENCE?: string;
  CLOUD_WEAVE_ENABLE_TEST_SEED?: string;
  VAULT_MASTER_KEY?: string;
  CODEX_OAUTH_CLIENT_ID?: string;
  CODEX_OAUTH_CLIENT_SECRET?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  CLOUD_WEAVE_OWNER_ID?: string;
  CLOUD_WEAVE_MCP_SERVERS?: string;
}

export interface Actor {
  id: string;
  role: Role | null;
}

export interface RuntimeMode {
  readonly local: boolean;
  readonly testSeed: boolean;
  readonly mockInference: boolean;
}

export function workspace(env: ControlPlaneEnv) {
  return env.WORKSPACE_DO.getByName(WORKSPACE_ID);
}

export function localOrigin(origin?: string): boolean {
  if (!origin) return false;
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname);
  } catch {
    return false;
  }
}

export function resolveRuntimeMode(env: ControlPlaneEnv, requestUrl?: string): RuntimeMode {
  const local =
    localOrigin(env.APP_ORIGIN) &&
    (requestUrl === undefined || localOrigin(requestUrl)) &&
    !env.CF_ACCESS_AUD &&
    !env.CF_ACCESS_TEAM_DOMAIN;
  return {
    local,
    testSeed: local && env.CLOUD_WEAVE_ENABLE_TEST_SEED === "1",
    mockInference: local && env.CLOUD_WEAVE_MOCK_INFERENCE === "1",
  };
}

function constantTimeMatch(left: string, right: string): boolean {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  let mismatch = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) mismatch |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return mismatch === 0;
}

export function verifyAccessServiceToken(headers: Headers, env: ControlPlaneEnv): boolean {
  if (!env.CF_ACCESS_CLIENT_ID && !env.CF_ACCESS_CLIENT_SECRET) return true;
  const id = constantTimeMatch(headers.get("CF-Access-Client-Id") ?? "", env.CF_ACCESS_CLIENT_ID ?? "");
  const secret = constantTimeMatch(headers.get("CF-Access-Client-Secret") ?? "", env.CF_ACCESS_CLIENT_SECRET ?? "");
  return Boolean(env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET && id && secret);
}

const AssertionSchema = z.object({
  iss: z.string(),
  aud: z.array(z.string()),
  exp: z.number(),
  nbf: z.number().optional(),
  sub: z.string().min(1).optional(),
  email: z.email().optional(),
  common_name: z.string().optional(),
});
const JwksSchema = z.object({
  keys: z.array(z.object({ kid: z.string(), kty: z.literal("RSA"), n: z.string(), e: z.string() })),
});
let jwks: { origin: string; expiresAt: number; keys: z.infer<typeof JwksSchema>["keys"] } | undefined;

async function accessActor(request: Request, env: ControlPlaneEnv): Promise<string | undefined> {
  const jwt = request.headers.get("Cf-Access-Jwt-Assertion");
  const domain = env.CF_ACCESS_TEAM_DOMAIN;
  if (!jwt || jwt.length > 16384 || !domain || !env.CF_ACCESS_AUD) return;
  try {
    const origin = new URL(domain.includes("://") ? domain : `https://${domain}`).origin;
    if (!origin.startsWith("https://")) return;
    const [head, payload, signature, ...rest] = jwt.split(".");
    if (!head || !payload || !signature || rest.length) return;
    const decoder = new TextDecoder();
    const { kid } = z.object({ alg: z.literal("RS256"), kid: z.string() })
      .parse(JSON.parse(decoder.decode(decodeBase64Url(head))));
    const claims = AssertionSchema.parse(JSON.parse(decoder.decode(decodeBase64Url(payload))));
    const now = Date.now();
    if (
      claims.iss !== origin ||
      !claims.aud.includes(env.CF_ACCESS_AUD) ||
      claims.exp <= now / 1000 ||
      (claims.nbf ?? 0) > now / 1000
    ) return;
    if (jwks?.origin !== origin || jwks.expiresAt <= now || !jwks.keys.some((key) => key.kid === kid)) {
      const response = await fetch(`${origin}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) return;
      jwks = { origin, expiresAt: now + 300_000, keys: JwksSchema.parse(await response.json()).keys };
    }
    const jwk = jwks.keys.find((key) => key.kid === kid);
    if (!jwk) return;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    if (await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, decodeBase64Url(signature), new TextEncoder().encode(`${head}.${payload}`))) {
      return claims.email ?? claims.sub ?? claims.common_name;
    }
  } catch {
    return;
  }
}

export async function createVoidBindingsContext(request: Request, env: ControlPlaneEnv) {
  let actor: Actor = { id: "anonymous", role: null };
  const mode = resolveRuntimeMode(env, request.url);
  if (mode.local) {
    // Browsers cannot set headers on a WebSocket handshake, so local upgrades may name the actor in the query.
    const query = request.headers.get("Upgrade")?.toLowerCase() === "websocket" ? new URL(request.url).searchParams : undefined;
    const header = (name: string, param: string) => request.headers.get(name) ?? query?.get(param) ?? null;
    const id = header("X-Cloud-Weave-Actor", "actor")?.trim().slice(0, 128) || "demo-owner";
    const headerRole = RoleSchema.safeParse(header("X-Cloud-Weave-Role", "role"));
    actor = { id, role: headerRole.data ?? (id === "demo-owner" ? "owner" : "operator") };
  } else {
    const id = await accessActor(request, env);
    if (id) actor = { id, role: id === env.CLOUD_WEAVE_OWNER_ID ? "owner" : (await workspace(env).getMember(id))?.role ?? null };
    else if (env.CF_ACCESS_CLIENT_ID && verifyAccessServiceToken(request.headers, env)) {
      actor = { id: env.CF_ACCESS_CLIENT_ID, role: "operator" };
    }
  }
  return { env, actor, local: mode.local, mode };
}

export type VoidEnv = {
  Bindings: ControlPlaneEnv;
  Variables: { bindings: Awaited<ReturnType<typeof createVoidBindingsContext>> };
};

export const voidBindings: MiddlewareHandler<VoidEnv> = async (context, next) => {
  const origin = context.req.header("Origin");
  const actualOrigin = new URL(context.req.url).origin;
  const writes = !["GET", "HEAD", "OPTIONS"].includes(context.req.method);
  if (
    origin &&
    (writes || context.req.header("Upgrade")?.toLowerCase() === "websocket") &&
    origin !== actualOrigin &&
    origin !== context.env.APP_ORIGIN
  ) throw new ApiError(403, "Invalid request origin");
  context.set("bindings", await createVoidBindingsContext(context.req.raw, context.env));
  await next();
};

export function requirePermission(permission: Permission, audit = false): MiddlewareHandler<VoidEnv> {
  return async (context, next) => {
    const { actor, env } = context.var.bindings;
    const allowed = hasPermission(actor.role, permission);
    if (audit || !allowed) {
      await workspace(env).appendAudit({
        id: crypto.randomUUID(),
        actorId: actor.id,
        permission,
        outcome: allowed ? "allowed" : "denied",
        timestampMs: Date.now(),
        targetId: context.req.param("id") ?? context.req.param("nodeId"),
      });
    }
    if (!allowed) return context.json({ error: "Forbidden" }, 403);
    await next();
  };
}
