import {
  decodeBase64Url, encodeBase64Url, LoopbackGrantSchema, OAuthProviderSchema, OAuthStartSchema, ProviderConnectionSchema,
} from "@cloud-weave/protocol";
import type { LoopbackGrant, OAuthProvider, OAuthStart, ProviderConnection } from "@cloud-weave/protocol";
import { z } from "zod";
import { ApiError, rows } from "../storage.js";
import { resolveRuntimeMode } from "../void-bindings.js";
import type { ControlPlaneEnv } from "../void-bindings.js";

export { OAuthProviderSchema };

const encoder = new TextEncoder();
const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().optional(),
  expires_in: z.number().positive().optional(),
  scope: z.string().optional(),
  account_id: z.string().optional(),
});
const stateSchema = z.object({
  provider: OAuthProviderSchema,
  actorId: z.string(),
  verifier: z.string(),
  generation: z.number().int().nonnegative().default(0),
});
const vaultSchema = z.object({
  expiresAt: z.number().optional(),
  token: tokenSchema,
});
const endpoints = {
  gemini: {
    authorize: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
    scopes: "openid email https://www.googleapis.com/auth/cloud-platform",
  },
  codex: {
    authorize: "https://auth.openai.com/oauth/authorize",
    token: "https://auth.openai.com/oauth/token",
    scopes: "openid profile email offline_access",
  },
};

/** Client ID the local loopback authorization server accepts in dev and E2E. */
export const LOOPBACK_CLIENT_ID = "cloud-weave-loopback";
const loopbackCode = z.string().regex(/^loopback\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{16,})$/);

async function challengeFor(verifier: string) {
  return encodeBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))));
}

/**
 * Issue an authorization code from the local loopback authorization server. The code binds the
 * PKCE challenge, so the token exchange still has to present the matching verifier.
 */
export function loopbackAuthorize(query: Record<string, string>): LoopbackGrant {
  const params = z.object({
    client_id: z.literal(LOOPBACK_CLIENT_ID),
    response_type: z.literal("code"),
    code_challenge_method: z.literal("S256"),
    code_challenge: z.base64url().length(43),
    state: z.base64url().length(43),
    redirect_uri: z.url(),
  }).parse(query);
  const nonce = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  return LoopbackGrantSchema.parse({
    code: `loopback.${params.code_challenge}.${nonce}`,
    state: params.state,
    redirectUri: params.redirect_uri,
  });
}

export class OAuthVault {
  private readonly refreshing = new Map<OAuthProvider, Promise<z.infer<typeof tokenSchema> | null>>();

  constructor(private readonly sql: SqlStorage, private readonly env: ControlPlaneEnv) {}

  private configured(provider: OAuthProvider) {
    return provider === "codex"
      ? { id: this.env.CODEX_OAUTH_CLIENT_ID, secret: this.env.CODEX_OAUTH_CLIENT_SECRET }
      : { id: this.env.GOOGLE_OAUTH_CLIENT_ID, secret: this.env.GOOGLE_OAUTH_CLIENT_SECRET };
  }

  /** The loopback server stands in for an unconfigured provider only on a local test-seeded deployment. */
  private loopback(provider: OAuthProvider): boolean {
    return !this.configured(provider).id && resolveRuntimeMode(this.env).testSeed;
  }

  private credentials(provider: OAuthProvider) {
    return this.loopback(provider) ? { id: LOOPBACK_CLIENT_ID, secret: undefined } : this.configured(provider);
  }

  private async key() {
    const configured = this.env.VAULT_MASTER_KEY;
    const { local } = resolveRuntimeMode(this.env);
    if ((!configured && !local) || (configured && configured.length < 32)) {
      throw new ApiError(503, "Set a vault master key of at least 32 characters");
    }
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(configured || "cloud-weave-local-vault-key"));
    return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
  }

  private async seal(value: unknown, context: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
      await this.key(),
      encoder.encode(JSON.stringify(value)),
    );
    return `${encodeBase64Url(iv)}.${encodeBase64Url(new Uint8Array(ciphertext))}`;
  }

  private async open(value: string, context: string): Promise<unknown> {
    const [nonce, ciphertext] = value.split(".");
    if (!nonce || !ciphertext) throw new Error("Invalid vault ciphertext");
    const bytes = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: decodeBase64Url(nonce), additionalData: encoder.encode(context) },
      await this.key(),
      decodeBase64Url(ciphertext),
    );
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  private redirectUri(provider: OAuthProvider): string {
    if (!this.env.APP_ORIGIN) throw new ApiError(503, "OAuth redirect origin is missing");
    return new URL(`/api/oauth/${provider}/callback`, this.env.APP_ORIGIN).href;
  }

  private generation(provider: OAuthProvider): number {
    return this.sql.exec<{ generation: number }>(
      "SELECT generation FROM oauth_generations WHERE provider = ?",
      provider,
    ).toArray()[0]?.generation ?? 0;
  }

  async start(provider: OAuthProvider, actorId: string): Promise<OAuthStart> {
    const isLoopback = this.loopback(provider);
    const { id } = this.credentials(provider);
    if (!id) throw new ApiError(503, "OAuth client is not configured");
    const generation = this.generation(provider);
    const state = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const verifier = encodeBase64Url(crypto.getRandomValues(new Uint8Array(48)));
    const challenge = await challengeFor(verifier);
    const authorizationUrl = new URL(isLoopback
      ? new URL(`/api/oauth/${provider}/loopback/authorize`, this.env.APP_ORIGIN).href
      : endpoints[provider].authorize);
    authorizationUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: id,
      redirect_uri: this.redirectUri(provider),
      scope: endpoints[provider].scopes,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      ...(provider === "gemini" ? { access_type: "offline" } : { codex_cli_simplified_flow: "true" }),
    }).toString();
    const encrypted = await this.seal({ provider, actorId, verifier, generation }, `pkce:${state}`);
    this.sql.exec("DELETE FROM oauth_pkce_states WHERE expires_at <= ?", Date.now());
    this.sql.exec("INSERT INTO oauth_pkce_states VALUES (?, ?, ?)", state, Date.now() + 600_000, encrypted);
    return OAuthStartSchema.parse({
      provider,
      state,
      authorizationUrl: authorizationUrl.href,
      mode: isLoopback ? "loopback" : "redirect",
    });
  }

  private async exchange(provider: OAuthProvider, fields: Record<string, string>) {
    if (this.loopback(provider)) return this.loopbackExchange(provider, fields);
    const { id, secret } = this.credentials(provider);
    if (!id) throw new ApiError(503, "OAuth client is not configured");
    const response = await fetch(endpoints[provider].token, {
      method: "POST",
      body: new URLSearchParams({ ...fields, client_id: id, ...(secret ? { client_secret: secret } : {}) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new ApiError(502, "Provider rejected the OAuth exchange");
    const token = tokenSchema.safeParse(await response.json());
    if (!token.success) throw new ApiError(502, "Provider returned invalid credentials");
    return token.data;
  }

  private async loopbackExchange(provider: OAuthProvider, fields: Record<string, string>) {
    if (fields.grant_type === "refresh_token" && fields.refresh_token) {
      return {
        access_token: `loopback-${provider}-${encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)))}`,
        refresh_token: fields.refresh_token,
      };
    }
    const code = loopbackCode.safeParse(fields.code);
    if (!code.success || !fields.code_verifier) throw new ApiError(502, "Provider rejected the OAuth exchange");
    const [, challenge] = code.data.split(".");
    if (challenge !== await challengeFor(fields.code_verifier)) throw new ApiError(502, "Provider rejected the OAuth exchange");
    const secret = encodeBase64Url(crypto.getRandomValues(new Uint8Array(24)));
    return {
      access_token: `loopback-${provider}-${secret}`,
      refresh_token: `loopback-refresh-${secret}`,
      scope: endpoints[provider].scopes,
      account_id: `${provider}@loopback.local`,
    };
  }

  async callback(provider: OAuthProvider, actorId: string, state: string, code: string) {
    const [row] = this.sql.exec<{ encrypted: string }>(
      "SELECT encrypted FROM oauth_pkce_states WHERE state = ? AND expires_at > ?",
      state,
      Date.now(),
    ).toArray();
    if (!row) throw new ApiError(400, "Invalid or expired OAuth state");
    const saved = stateSchema.parse(await this.open(row.encrypted, `pkce:${state}`));
    if (saved.provider !== provider || saved.actorId !== actorId) {
      throw new ApiError(403, "OAuth state belongs to a different connection");
    }
    if (saved.generation !== this.generation(provider)) throw new ApiError(409, "OAuth connection has been reset");
    const consumed = this.sql.exec("DELETE FROM oauth_pkce_states WHERE state = ? AND expires_at > ?", state, Date.now());
    if (!consumed.rowsWritten) throw new ApiError(409, "OAuth state has already been used");
    const token = await this.exchange(provider, {
      grant_type: "authorization_code",
      code,
      code_verifier: saved.verifier,
      redirect_uri: this.redirectUri(provider),
    });
    const encrypted = await this.encryptToken(provider, token);
    const connection: ProviderConnection = {
      providerId: provider,
      authMode: "oauth_pkce",
      status: "connected",
      accountLabel: this.loopback(provider) ? token.account_id ?? null : null,
      scopes: (token.scope ?? endpoints[provider].scopes).split(/\s+/).filter(Boolean),
      lastValidatedAt: new Date().toISOString(),
      encryptedAtRest: true,
    };
    if (saved.generation !== this.generation(provider)) throw new ApiError(409, "OAuth connection has been reset");
    this.sql.exec("INSERT OR REPLACE INTO oauth_vault VALUES (?, ?, ?)", provider, encrypted, JSON.stringify(connection));
    return connection;
  }

  private encryptToken(provider: OAuthProvider, token: z.infer<typeof tokenSchema>) {
    return this.seal({ token, expiresAt: token.expires_in ? Date.now() + 1000 * token.expires_in : undefined }, `oauth:${provider}`);
  }

  disconnect(provider: OAuthProvider): void {
    this.sql.exec(
      "INSERT INTO oauth_generations VALUES (?, 1) ON CONFLICT(provider) DO UPDATE SET generation = generation + 1",
      provider,
    );
    this.sql.exec("DELETE FROM oauth_vault WHERE provider = ?", provider);
  }

  connections() {
    return rows(this.sql, ProviderConnectionSchema, "SELECT data FROM oauth_vault ORDER BY provider");
  }

  async credential(provider: OAuthProvider) {
    const existing = this.refreshing.get(provider);
    if (existing) return existing;
    const task = this.loadToken(provider);
    this.refreshing.set(provider, task);
    try {
      return await task;
    } finally {
      this.refreshing.delete(provider);
    }
  }

  private async loadToken(provider: OAuthProvider) {
    const [row] = this.sql.exec<{ encrypted: string }>(
      "SELECT encrypted FROM oauth_vault WHERE provider = ?",
      provider,
    ).toArray();
    if (!row) return null;
    const generation = this.generation(provider);
    const { token, expiresAt } = vaultSchema.parse(await this.open(row.encrypted, `oauth:${provider}`));
    if (this.generation(provider) !== generation) return null;
    if (expiresAt === undefined || expiresAt > Date.now() + 30_000) return token;
    if (!token.refresh_token) return expiresAt > Date.now() ? token : null;
    const fresh = await this.exchange(provider, { grant_type: "refresh_token", refresh_token: token.refresh_token });
    const renewed = { ...fresh, refresh_token: fresh.refresh_token ?? token.refresh_token };
    const encrypted = await this.encryptToken(provider, renewed);
    if (this.generation(provider) !== generation) return null;
    const change = this.sql.exec(
      "UPDATE oauth_vault SET encrypted = ? WHERE provider = ? AND encrypted = ?",
      encrypted,
      provider,
      row.encrypted,
    );
    return change.rowsWritten ? renewed : null;
  }
}
