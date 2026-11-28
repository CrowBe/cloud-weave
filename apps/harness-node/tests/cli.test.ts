import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_LEASE_AUDIENCE,
  DEFAULT_LEASE_ISSUER,
  exportPublicKeyBase64Url,
  generateEd25519KeyPair,
} from "@cloud-weave/protocol";
import { describe, expect, test, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { ControlPlaneClient, NodeStore, loadConfig } from "../src/config.js";

describe("harness CLI and NodeStore", () => {
  test("prints help and rejects unknown arguments", () => {
    const write = vi.fn();
    expect(runCli(["--help"], write)).toBe(0);
    expect(write).toHaveBeenCalledWith("Usage: harness [--help]");
    expect(write).toHaveBeenCalledWith("Commands: login, up, grant, revoke --all, mock-fleet");
    expect(runCli(["unknown"], write)).toBe(1);
  });

  test("logs in, pins the workspace key with 0o600 permissions, requests a scoped lease, and revokes node leases", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cw-cli-test-"));
    const workspacePublicKey = await exportPublicKeyBase64Url((await generateEd25519KeyPair()).publicKey);
    const http = vi.fn(async (url: URL, request: RequestInit) => {
      const args: unknown = JSON.parse(String(request.body));
      if (url.pathname === "/api/fleet/nodes") {
        expect(args).toMatchObject({ id: "test-node", name: "Test node", publicKey: expect.any(String) });
        return Response.json({ workspacePublicKey, issuer: DEFAULT_LEASE_ISSUER, audience: DEFAULT_LEASE_AUDIENCE }, { status: 201 });
      }
      if (url.pathname === "/api/fleet/leases/request") {
        expect(args).toMatchObject({ deviceId: "test-node", scopes: ["device:inference"], durationMs: 30_000 });
        return Response.json({ id: "requested" });
      }
      expect(url.pathname).toBe("/api/fleet/leases/revoke-all");
      expect(args).toEqual({ deviceId: "test-node" });
      return Response.json([]);
    });

    try {
      const print = vi.fn();
      expect(await runCli(["login", "--config-dir", dir, "--node-id", "test-node", "--name", "Test node"], print, { fetch: http as typeof fetch })).toBe(0);
      expect(print).toHaveBeenCalledWith("Registered test-node with http://127.0.0.1:8787");
      expect(await loadConfig(dir)).toMatchObject({ id: "test-node", workspacePublicKey });
      expect((await stat(join(dir, "node.json"))).mode & 0o777).toBe(0o600);
      expect(await runCli(["grant", "--config-dir", dir, "--scope", "device:inference", "--ttl", "30"], print, { fetch: http as typeof fetch })).toBe(0);
      expect(await runCli(["revoke", "--config-dir", dir, "--all"], print, { fetch: http as typeof fetch })).toBe(0);
      expect(http).toHaveBeenCalledTimes(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("enforces workspace key pinning (TOFU) and rejects conflicting node IDs in an existing config dir", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cw-cli-tofu-"));
    const firstKey = await exportPublicKeyBase64Url((await generateEd25519KeyPair()).publicKey);
    const rotatedKey = await exportPublicKeyBase64Url((await generateEd25519KeyPair()).publicKey);
    let currentKey = firstKey;

    const http = vi.fn(async () => Response.json({
      workspacePublicKey: currentKey,
      issuer: DEFAULT_LEASE_ISSUER,
      audience: DEFAULT_LEASE_AUDIENCE,
    }, { status: 201 }));

    try {
      const print = vi.fn();
      expect(await runCli(["login", "--config-dir", dir, "--node-id", "node-a", "--name", "Node A"], print, { fetch: http as typeof fetch })).toBe(0);

      // Conflicting node ID in the same directory
      const conflictLogs: string[] = [];
      expect(await runCli(["login", "--config-dir", dir, "--node-id", "node-b"], (m) => { conflictLogs.push(m); }, { fetch: http as typeof fetch })).toBe(1);
      expect(conflictLogs.at(-1)).toContain("Config directory already belongs to another node");

      // Key pinning mismatch when control plane returns a different workspace public key
      currentKey = rotatedKey;
      const pinLogs: string[] = [];
      expect(await runCli(["login", "--config-dir", dir, "--node-id", "node-a"], (m) => { pinLogs.push(m); }, { fetch: http as typeof fetch })).toBe(1);
      expect(pinLogs.at(-1)).toContain("Workspace public key changed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects non-HTTPS remote control plane URLs, grant/up before login, and revoke without --all", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cw-cli-err-"));
    try {
      // Non-HTTPS remote URL rejected
      const httpLogs: string[] = [];
      expect(await runCli([
        "login", "--config-dir", dir, "--node-id", "remote-node", "--control-plane", "http://control.example.com",
      ], (m) => { httpLogs.push(m); })).toBe(1);
      expect(httpLogs.at(-1)).toContain("HTTPS");

      // Embedded credentials in HTTPS URL rejected
      expect(() => new ControlPlaneClient("https://user:pass@control.example.com")).toThrow("HTTPS");

      // grant before login
      const grantLogs: string[] = [];
      expect(await runCli(["grant", "--config-dir", dir, "--scope", "device:exec"], (m) => { grantLogs.push(m); })).toBe(1);
      expect(grantLogs.at(-1)).toContain("Run harness login");

      // up before login
      const upLogs: string[] = [];
      expect(await runCli(["up", "--config-dir", dir], (m) => { upLogs.push(m); })).toBe(1);
      expect(upLogs.at(-1)).toContain("Run harness login");

      // revoke without --all
      const revokeLogs: string[] = [];
      expect(await runCli(["revoke", "--config-dir", dir], (m) => { revokeLogs.push(m); })).toBe(1);
      expect(revokeLogs.at(-1)).toContain("Pass --all");

      // Unexpected issuer/audience rejected by ControlPlaneClient
      const workspacePublicKey = await exportPublicKeyBase64Url((await generateEd25519KeyPair()).publicKey);
      const badIssuerFetch = vi.fn(async () => Response.json({
        workspacePublicKey,
        issuer: "wrong-issuer",
        audience: DEFAULT_LEASE_AUDIENCE,
      }));
      const store = new NodeStore(dir, { fetch: badIssuerFetch as typeof fetch });
      await expect(store.enrollNode({ nodeId: "bad-iss", name: "Bad Iss" }))
        .rejects.toThrow("unexpected lease issuer or audience");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
