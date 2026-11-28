#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { DeviceGrantScopeSchema } from "@cloud-weave/protocol";
import { DEMO_NODES } from "@cloud-weave/protocol/demo";
import { z } from "zod";
import { NodeStore, defaultConfigDir } from "./config.js";
import { runDaemon } from "./daemon.js";

const options = {
  "control-plane": { type: "string" },
  "node-id": { type: "string" },
  name: { type: "string" },
  "config-dir": { type: "string" },
  "allow-root": { type: "string" },
  mock: { type: "boolean" },
  scope: { type: "string" },
  ttl: { type: "string" },
  reason: { type: "string" },
  all: { type: "boolean" },
} as const;

const commands = {
  login: ["control-plane", "node-id", "name", "config-dir"],
  up: ["control-plane", "config-dir", "allow-root", "mock"],
  grant: ["control-plane", "config-dir", "scope", "ttl", "reason"],
  revoke: ["control-plane", "config-dir", "all"],
  "mock-fleet": ["control-plane", "config-dir"],
} as const;

async function withSignals(run: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await run(controller.signal);
  } finally {
    stop();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

async function execute(
  command: keyof typeof commands,
  args: readonly string[],
  write: (message: string) => void,
  fetchImpl?: typeof fetch,
): Promise<number> {
  const { values } = parseArgs({ args: [...args], options });
  const allowed: readonly string[] = commands[command];
  const extra = Object.keys(values).find((key) => !allowed.includes(key));
  if (extra) throw new Error(`Unsupported option for ${command}: --${extra}`);
  const directory = resolve(values["config-dir"] ?? defaultConfigDir());
  const controlPlane = values["control-plane"];
  const store = new NodeStore(directory, { fetch: fetchImpl });

  if (command === "login") {
    const config = await store.enrollNode({ controlPlane, nodeId: values["node-id"], name: values.name });
    write(`Registered ${config.id} with ${new URL(config.controlPlane).origin}`);
  } else if (command === "up") {
    const config = await store.loadRegisteredNode(controlPlane);
    const root = values["allow-root"] ? resolve(values["allow-root"]) : await store.ensureDefaultRoot();
    await withSignals((signal) => runDaemon(config, { root, signal, mock: values.mock ?? false, log: write }));
  } else if (command === "grant") {
    const scope = DeviceGrantScopeSchema.parse(values.scope);
    const ttl = z.coerce.number().int().min(1).max(3600).parse(values.ttl ?? "300");
    const request = await store.requestLease({ controlPlane, scopes: [scope], durationMs: ttl * 1000, reason: values.reason });
    write(JSON.stringify(request));
  } else if (command === "revoke") {
    if (!values.all) throw new Error("Pass --all to revoke the node's active leases");
    const revoked = await store.revokeAllLeases({ controlPlane });
    write(JSON.stringify(revoked));
  } else {
    const fleetDir = values["config-dir"] ? directory : join(directory, "mock-fleet");
    const nodes = await Promise.all(DEMO_NODES.map(async ({ id, name }) => {
      const nodeStore = new NodeStore(join(fleetDir, id), { fetch: fetchImpl });
      const config = await nodeStore.enrollNode({ controlPlane, nodeId: id, name, mock: true });
      const root = await nodeStore.ensureDefaultRoot();
      return { config, root };
    }));
    await withSignals(async (signal) => {
      const stop = new AbortController();
      const combined = AbortSignal.any([signal, stop.signal]);
      const jobs = nodes.map(({ config, root }) => runDaemon(config, { root, signal: combined, mock: true, log: write }));
      try {
        await Promise.all(jobs);
      } finally {
        stop.abort();
        await Promise.allSettled(jobs);
      }
    });
  }
  return 0;
}

export function runCli(
  args: readonly string[],
  write: (message: string) => void = console.log,
  deps?: { fetch?: typeof fetch },
): number | Promise<number> {
  const [command, ...rest] = args;
  if (!command || command === "--help" || command === "-h") {
    write("Usage: harness [--help]");
    write("Commands: login, up, grant, revoke --all, mock-fleet");
    return 0;
  }
  if (!Object.hasOwn(commands, command)) {
    write(`Unknown arguments: ${args.join(" ")}`);
    return 1;
  }
  return execute(command as keyof typeof commands, rest, write, deps?.fetch).catch((error: unknown) => {
    write(error instanceof Error ? error.message : "Harness command failed");
    return 1;
  });
}

const script = process.argv[1];
if (script && pathToFileURL(realpathSync(script)).href === import.meta.url) {
  process.exitCode = await runCli(process.argv.slice(2));
}
