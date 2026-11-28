import type { RegisteredConfig } from "./config.js";
import { LeaseVerifier } from "./lease-verifier.js";
import { NodeSession } from "./node-session.js";
import { createLiveRuntime, createMockRuntime } from "./runtime.js";
import { NodeWsClient } from "./ws-client.js";

export interface RunDaemonOptions {
  root: string;
  mock: boolean;
  signal: AbortSignal;
  log?: (message: string) => void;
}

export async function runDaemon(config: RegisteredConfig, options: RunDaemonOptions): Promise<void> {
  const runtime = options.mock
    ? await createMockRuntime({ deviceId: config.id, root: options.root })
    : await createLiveRuntime({ root: options.root, platform: process.platform, signal: options.signal });
  const leases = new LeaseVerifier(config.workspacePublicKey, config.id);
  const session = new NodeSession({ deviceId: config.id, leases, runtime, log: options.log });
  const client = new NodeWsClient(config, {
    log: options.log,
    authenticated: (connection) => session.onAuthenticated(connection),
    frame: (frame, connection) => session.handleFrame(frame, connection),
  });

  try {
    await client.run(options.signal);
  } finally {
    await session.close();
  }
}
