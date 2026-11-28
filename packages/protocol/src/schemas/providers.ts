import { z } from "zod";
import { ToolRiskLevelSchema } from "./tools.js";

export const ProviderIdSchema = z.enum(["codex", "workers_ai", "gemini", "local_node"]);
export const OAuthProviderSchema = z.enum(["codex", "gemini"]);

export const ProviderConnectionSchema = z.object({
  providerId: ProviderIdSchema,
  status: z.enum(["disconnected", "connecting", "connected", "error"]),
  authMode: z.enum(["oauth_pkce", "api_key", "binding", "device"]),
  accountLabel: z.string().nullable(),
  scopes: z.array(z.string()),
  lastValidatedAt: z.iso.datetime().nullable(),
  encryptedAtRest: z.boolean(),
});

export const RoutingPolicySchema = z.object({
  mode: z.enum(["balanced", "privacy_first", "latency_first", "cost_first"]),
  allowLocalGpu: z.boolean(),
  allowFrontierFallback: z.boolean(),
  guardrailApprovalThreshold: ToolRiskLevelSchema,
  preferredFrontierProvider: OAuthProviderSchema.nullable(),
  microSlmModel: z.string().min(1).nullable(),
});

export type ProviderId = z.infer<typeof ProviderIdSchema>;
export type OAuthProvider = z.infer<typeof OAuthProviderSchema>;
export type ProviderConnection = z.infer<typeof ProviderConnectionSchema>;
export type RoutingPolicy = z.infer<typeof RoutingPolicySchema>;

export const DEFAULT_ROUTING_POLICY: RoutingPolicy = {
  mode: "balanced",
  allowLocalGpu: true,
  allowFrontierFallback: true,
  guardrailApprovalThreshold: "high",
  preferredFrontierProvider: null,
  microSlmModel: null,
};

export function createDefaultProviderConnections(): Record<ProviderId, ProviderConnection> {
  return {
    codex: {
      providerId: "codex",
      authMode: "oauth_pkce",
      status: "disconnected",
      accountLabel: null,
      scopes: [],
      lastValidatedAt: null,
      encryptedAtRest: false,
    },
    gemini: {
      providerId: "gemini",
      authMode: "oauth_pkce",
      status: "disconnected",
      accountLabel: null,
      scopes: [],
      lastValidatedAt: null,
      encryptedAtRest: false,
    },
    workers_ai: {
      providerId: "workers_ai",
      authMode: "binding",
      status: "disconnected",
      accountLabel: null,
      scopes: [],
      lastValidatedAt: null,
      encryptedAtRest: false,
    },
    local_node: {
      providerId: "local_node",
      authMode: "device",
      status: "disconnected",
      accountLabel: null,
      scopes: [],
      lastValidatedAt: null,
      encryptedAtRest: false,
    },
  };
}
