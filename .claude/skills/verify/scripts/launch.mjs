#!/usr/bin/env node
// Launch an isolated Cloud Weave stack for verification: control plane (cf dev) + seeded workspace + mock fleet.
// Usage: node .claude/skills/verify/scripts/launch.mjs --run-id <id> [--port 8787] [--seed-now <ms>]
import { access, copyFile, mkdir, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  api, args, controlPlaneDir, descendantGroups, E2E_EPOCH_MS, ensureEvidence, evidenceDir, fleetNodeIds, harnessCli, main, portIsFree,
  readRun, repoRoot, signalGroup, startGroup, stateDir, waitFor, writeRun,
} from "./lib.mjs";

await main(async () => {
  const { runId, values } = args({ port: { type: "string" }, "seed-now": { type: "string" } });
  const port = Number(values.port ?? "8787");
  const seedNow = Number(values["seed-now"] ?? E2E_EPOCH_MS);
  const base = `http://127.0.0.1:${port}`;
  const state = stateDir(runId);

  const previous = await readRun(runId);
  if (previous) throw new Error(`Run ${runId} already has state at ${state}. Run cleanup.mjs --run-id ${runId} first, or pick a new run id.`);
  if (!await portIsFree(port)) throw new Error(`Port ${port} is busy. Never drive an instance this run did not start; pick --port or stop the owner.`);

  if (!await access(harnessCli).then(() => true, () => false)) {
    console.log("[launch] building workspace packages (harness-node dist is missing)");
    const build = spawnSync("pnpm", ["build"], { cwd: repoRoot, stdio: "inherit" });
    if (build.status !== 0) throw new Error("pnpm build failed");
  }

  await mkdir(join(state, "logs"), { recursive: true });
  await ensureEvidence(runId);
  const run = {
    runId, port, baseUrl: base, stateDir: state, evidenceDir: evidenceDir(runId),
    workerdState: join(state, "workerd"), fleetDir: join(state, "fleet"), seedNowMs: seedNow,
    startedAt: new Date().toISOString(), processes: [],
  };
  await writeRun(run);

  const env = {
    ...process.env, CLOUD_WEAVE_TEST_STATE_DIR: run.workerdState,
    CLOUD_WEAVE_MOCK_INFERENCE: "1", CLOUD_WEAVE_ENABLE_TEST_SEED: "1", APP_ORIGIN: base,
  };
  // Port 8787 is the repo's own `dev:e2e` script. Other ports run the same command with the port swapped.
  const [command, commandArgs, cwd] = port === 8787
    ? ["pnpm", ["--filter", "@cloud-weave/control-plane", "dev:e2e"], repoRoot]
    : ["pnpm", ["exec", "cf", "dev", "--", "--port", String(port), "--strictPort"], controlPlaneDir];
  const serverLog = join(state, "logs/control-plane.log");
  const server = startGroup(command, commandArgs, { cwd, env, logPath: serverLog });
  run.processes.push({ name: "control-plane", pid: server.pid, pgid: server.pid, command: [command, ...commandArgs].join(" "), log: serverLog });
  await writeRun(run);
  console.log(`[launch] control plane pgid ${server.pid}: ${[command, ...commandArgs].join(" ")}`);

  try {
    await waitFor("GET /api/health", async () => {
      const { status, json } = await api(base, "/api/health");
      return status === 200 && json?.status === "ok" ? true : undefined;
    }, 120_000);
    const seeded = await api(base, "/api/seed", { body: { nowMs: seedNow } });
    if (seeded.status !== 200 || seeded.json?.capabilities?.testSeed !== true || typeof seeded.json?.serverTimeMs !== "number") {
      throw new Error(`POST /api/seed returned ${seeded.status}`);
    }
    console.log(`[launch] seeded workspace at nowMs=${seedNow}`);

    const fleetLog = join(state, "logs/mock-fleet.log");
    const fleetArgs = [harnessCli, "mock-fleet", "--control-plane", base, "--config-dir", run.fleetDir];
    const fleet = startGroup(process.execPath, fleetArgs, { cwd: repoRoot, env: process.env, logPath: fleetLog });
    run.processes.push({ name: "mock-fleet", pid: fleet.pid, pgid: fleet.pid, command: ["node", ...fleetArgs].join(" "), log: fleetLog });
    await writeRun(run);
    console.log(`[launch] mock fleet pgid ${fleet.pid}`);

    await waitFor("both mock-fleet nodes online with Ed25519 keys", async () => {
      const { json } = await api(base, "/api/fleet/nodes");
      return fleetNodeIds.every((id) => json.some((node) => node.id === id && node.status === "online" && node.publicKey && node.hardware))
        ? true : undefined;
    }, 60_000);
    // Record every process group the launch spawned (pnpm, cf, Vite, workerd), so cleanup stops exactly these.
    for (const proc of run.processes) proc.groups = descendantGroups(proc.pid);
    run.readyAt = new Date().toISOString();
    await writeRun(run);
    console.log(JSON.stringify({ ready: true, runId, baseUrl: base, stateDir: state, evidenceDir: run.evidenceDir,
      processes: run.processes.map(({ name, pid, groups }) => ({ name, pid, groups })) }, null, 2));
  } catch (error) {
    // A failed launch tears down what it started; nothing else.
    for (const proc of [...run.processes].reverse()) {
      for (const group of new Set([proc.pgid, ...descendantGroups(proc.pid)])) signalGroup(group, "SIGKILL");
    }
    for (const proc of run.processes) await copyFile(proc.log, join(run.evidenceDir, `launch-failure-${proc.name}.log`)).catch(() => {});
    await rm(state, { recursive: true, force: true });
    throw new Error(`${error.message}\nProcess logs copied to ${run.evidenceDir}/launch-failure-*.log; disposable state removed.`);
  }
});
