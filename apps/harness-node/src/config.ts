import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_LEASE_AUDIENCE,
  DEFAULT_LEASE_ISSUER,
  DeviceRegistrationInputSchema,
  DeviceRegistrationResponseSchema,
  NodeIdSchema,
  PublicKeyBase64UrlSchema,
  exportPrivateKeyBase64Url,
  exportPublicKeyBase64Url,
  generateEd25519KeyPair,
  importPrivateKeyBase64Url,
} from "@cloud-weave/protocol";
import type {
  DeviceGrantScope,
  DeviceRegistrationInput,
  DeviceRegistrationResponse,
} from "@cloud-weave/protocol";
import { z } from "zod";

export const ControlPlaneUrlSchema = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password &&
    (url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
}, "Use HTTPS for remote control planes or HTTP on loopback");

export const NodeConfigSchema = z.object({
  id: NodeIdSchema,
  name: z.string().trim().min(1).max(150),
  controlPlane: ControlPlaneUrlSchema,
  privateKey: z.base64url(),
  publicKey: PublicKeyBase64UrlSchema,
  workspacePublicKey: PublicKeyBase64UrlSchema.optional(),
});

export type NodeConfig = z.infer<typeof NodeConfigSchema>;
export type RegisteredConfig = NodeConfig & { workspacePublicKey: string };

export const defaultConfigDir = (env: NodeJS.ProcessEnv = process.env): string =>
  join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "cloud-weave");

export const defaultControlPlane = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CLOUD_WEAVE_CONTROL_PLANE ?? "http://127.0.0.1:8787";

export function accessHeaders(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return {
    ...(env.CF_ACCESS_CLIENT_ID ? { "CF-Access-Client-Id": env.CF_ACCESS_CLIENT_ID } : {}),
    ...(env.CF_ACCESS_CLIENT_SECRET ? { "CF-Access-Client-Secret": env.CF_ACCESS_CLIENT_SECRET } : {}),
    ...(env.CF_ACCESS_JWT_ASSERTION ? { "Cf-Access-Jwt-Assertion": env.CF_ACCESS_JWT_ASSERTION } : {}),
    ...(env.CLOUD_WEAVE_ACTOR ? { "X-Cloud-Weave-Actor": env.CLOUD_WEAVE_ACTOR } : {}),
    ...(env.CLOUD_WEAVE_ROLE ? { "X-Cloud-Weave-Role": env.CLOUD_WEAVE_ROLE } : {}),
  };
}

export function parseConfig(input: unknown): NodeConfig {
  return NodeConfigSchema.parse(input);
}

export interface ControlPlaneClientOptions {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export class ControlPlaneClient {
  readonly baseUrl: URL;
  private readonly fetchImpl?: typeof fetch;
  private readonly env: NodeJS.ProcessEnv;

  constructor(controlPlane: string, options: ControlPlaneClientOptions = {}) {
    this.baseUrl = new URL(ControlPlaneUrlSchema.parse(controlPlane));
    this.fetchImpl = options.fetch;
    this.env = options.env ?? process.env;
  }

  private async post(pathname: string, payload: unknown): Promise<unknown> {
    const http = this.fetchImpl ?? globalThis.fetch;
    const response = await http(new URL(pathname, this.baseUrl), {
      method: "POST",
      headers: { ...accessHeaders(this.env), "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
    });
    const result: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const error = z.object({ error: z.string() }).safeParse(result).data?.error;
      throw new Error(`Control plane returned ${response.status}${error ? `: ${error}` : ""}`);
    }
    return result;
  }

  async registerNode(input: DeviceRegistrationInput): Promise<DeviceRegistrationResponse> {
    const body = DeviceRegistrationInputSchema.parse(input);
    const parsed = DeviceRegistrationResponseSchema.parse(await this.post("/api/fleet/nodes", body));
    if (parsed.issuer !== DEFAULT_LEASE_ISSUER || parsed.audience !== DEFAULT_LEASE_AUDIENCE) {
      throw new Error("Control plane returned an unexpected lease issuer or audience");
    }
    return parsed;
  }

  async requestLease(input: {
    deviceId: string;
    scopes: DeviceGrantScope[];
    durationMs: number;
    reason?: string;
  }): Promise<unknown> {
    return this.post("/api/fleet/leases/request", input);
  }

  async revokeAllLeases(deviceId: string): Promise<unknown> {
    return this.post("/api/fleet/leases/revoke-all", { deviceId });
  }
}

export interface EnrollNodeOptions {
  controlPlane?: string;
  nodeId?: string;
  name?: string;
  mock?: boolean;
}

export interface RequestLeaseOptions {
  controlPlane?: string;
  scopes: DeviceGrantScope[];
  durationMs: number;
  reason?: string;
}

export class NodeStore {
  private readonly fetchImpl?: typeof fetch;
  private readonly env: NodeJS.ProcessEnv;

  constructor(readonly directory: string, options: ControlPlaneClientOptions = {}) {
    this.fetchImpl = options.fetch;
    this.env = options.env ?? process.env;
  }

  private client(controlPlane: string): ControlPlaneClient {
    return new ControlPlaneClient(controlPlane, { fetch: this.fetchImpl, env: this.env });
  }

  async load(): Promise<NodeConfig | null> {
    try {
      return parseConfig(JSON.parse(await readFile(join(this.directory, "node.json"), "utf8")));
    } catch (error) {
      if (z.object({ code: z.literal("ENOENT") }).safeParse(error).success) return null;
      throw error;
    }
  }

  async save(config: NodeConfig): Promise<void> {
    const validated = parseConfig(config);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = join(this.directory, `node-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(validated, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      await rename(temporary, join(this.directory, "node.json"));
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async ensureDefaultRoot(): Promise<string> {
    const root = join(this.directory, "files");
    await mkdir(root, { recursive: true, mode: 0o700 });
    return root;
  }

  async loadRegisteredNode(controlPlane?: string): Promise<RegisteredConfig> {
    const config = await this.load();
    if (!config?.workspacePublicKey) throw new Error("Run harness login to register the node first");
    const updated = parseConfig({ ...config, controlPlane: controlPlane ?? config.controlPlane });
    await importPrivateKeyBase64Url(updated.privateKey);
    return { ...updated, workspacePublicKey: config.workspacePublicKey };
  }

  async enrollNode(options: EnrollNodeOptions = {}): Promise<RegisteredConfig> {
    const previous = await this.load();
    let config: NodeConfig;
    if (previous) {
      if (options.nodeId && previous.id !== options.nodeId) {
        throw new Error("Config directory already belongs to another node");
      }
      config = parseConfig({
        ...previous,
        controlPlane: options.controlPlane ?? previous.controlPlane,
        name: options.name ?? previous.name,
      });
    } else {
      const key = await generateEd25519KeyPair();
      const defaultId = hostname().toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 128) || "harness-node";
      config = parseConfig({
        id: options.nodeId ?? defaultId,
        name: options.name ?? hostname(),
        controlPlane: options.controlPlane ?? defaultControlPlane(this.env),
        privateKey: await exportPrivateKeyBase64Url(key.privateKey),
        publicKey: await exportPublicKeyBase64Url(key.publicKey),
      });
      await this.save(config);
    }

    const result = await this.client(config.controlPlane).registerNode({
      id: config.id,
      name: config.name,
      publicKey: config.publicKey,
      mock: options.mock ?? false,
    });

    if (config.workspacePublicKey && result.workspacePublicKey !== config.workspacePublicKey) {
      throw new Error("Workspace public key changed. Verify the new workspace identity before re-enrolling.");
    }

    const updated: RegisteredConfig = { ...config, workspacePublicKey: result.workspacePublicKey };
    await this.save(updated);
    return updated;
  }

  async requestLease(options: RequestLeaseOptions): Promise<unknown> {
    const config = await this.loadRegisteredNode(options.controlPlane);
    return this.client(config.controlPlane).requestLease({
      deviceId: config.id,
      scopes: options.scopes,
      durationMs: options.durationMs,
      reason: options.reason,
    });
  }

  async revokeAllLeases(options: { controlPlane?: string } = {}): Promise<unknown> {
    const config = await this.loadRegisteredNode(options.controlPlane);
    return this.client(config.controlPlane).revokeAllLeases(config.id);
  }
}

export function loadConfig(directory: string): Promise<NodeConfig | null> {
  return new NodeStore(directory).load();
}
