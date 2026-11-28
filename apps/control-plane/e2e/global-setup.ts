import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DeviceNodeRecordSchema } from "@cloud-weave/protocol";
import { z } from "zod";
import { E2E_EPOCH_MS, fleetNodeIds } from "./constants.js";

const base = "http://127.0.0.1:8787";
const appDir = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const harnessCli = join(repoRoot, "apps/harness-node/dist/cli.js");

async function portIsFree(port: number): Promise<boolean> {
  const server = createServer();
  return new Promise((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

async function waitFor<T>(label: string, check: () => Promise<T | undefined>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label}`, { cause: lastError });
}

function start(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, logPath: string): ChildProcess {
  const log = createWriteStream(logPath);
  // Each child leads its own process group so teardown can stop workerd and Vite grandchildren too.
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  return child;
}

async function stop(child: ChildProcess | undefined) {
  if (!child?.pid) return;
  const exited = child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve() : new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const signal = (name: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, name);
    } catch (error) {
      if (!z.object({ code: z.literal("ESRCH") }).safeParse(error).success) throw error;
    }
  };
  signal("SIGTERM");
  const timedOut = await Promise.race([exited.then(() => false), delay(8000, true)]);
  if (timedOut) {
    signal("SIGKILL");
    await exited;
  }
}

async function tail(path: string) {
  try {
    return (await readFile(path, "utf8")).split("\n").slice(-40).join("\n");
  } catch {
    return "(no log)";
  }
}

export default async function globalSetup() {
  if (!await portIsFree(8787)) throw new Error("Port 8787 is busy. Stop the running control plane before the E2E suite.");
  await access(harnessCli).catch(() => {
    throw new Error("apps/harness-node/dist/cli.js is missing. Run `pnpm build` first.");
  });
  const directory = await mkdtemp(join(tmpdir(), "cloud-weave-e2e-"));
  const fleetDir = join(directory, "fleet");
  const serverLog = join(directory, "control-plane.log");
  const fleetLog = join(directory, "mock-fleet.log");
  let server: ChildProcess | undefined;
  let fleet: ChildProcess | undefined;

  const teardown = async () => {
    await stop(fleet);
    await stop(server);
    await waitFor("port 8787 to be released", async () => await portIsFree(8787) ? true : undefined, 15_000);
    await rm(directory, { recursive: true, force: true });
    console.log("[e2e] control plane and mock fleet stopped; port 8787 is free.");
  };

  try {
    server = start("pnpm", ["dev:e2e"], appDir, { ...process.env, CLOUD_WEAVE_TEST_STATE_DIR: join(directory, "workerd") }, serverLog);
    await waitFor("the control plane health check", async () => {
      const response = await fetch(`${base}/api/health`);
      return response.ok ? true : undefined;
    }, 90_000);

    const seeded = await fetch(`${base}/api/seed`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ nowMs: E2E_EPOCH_MS }),
    });
    if (!seeded.ok) throw new Error(`Seeding failed with ${seeded.status}: ${await seeded.text()}`);

    fleet = start(process.execPath, [harnessCli, "mock-fleet", "--control-plane", base, "--config-dir", fleetDir], repoRoot, process.env, fleetLog);
    await waitFor("both mock-fleet nodes to authenticate", async () => {
      const response = await fetch(`${base}/api/fleet/nodes`);
      const nodes = z.array(DeviceNodeRecordSchema).parse(await response.json());
      return fleetNodeIds.every((id) => nodes.some((node) => node.id === id && node.status === "online" && node.publicKey && node.hardware))
        ? true : undefined;
    }, 60_000);
    process.env.CLOUD_WEAVE_E2E_FLEET_DIR = fleetDir;
    console.log(`[e2e] control plane on ${base} with ${fleetNodeIds.join(" and ")} online (state ${directory}).`);
  } catch (error) {
    console.error(`[e2e] control plane log:\n${await tail(serverLog)}\n[e2e] mock fleet log:\n${await tail(fleetLog)}`);
    await teardown();
    throw error;
  }
  return teardown;
}
