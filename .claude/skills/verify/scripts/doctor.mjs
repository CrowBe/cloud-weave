#!/usr/bin/env node
// Read-only health check: is this run's instance worth driving? Exits 1 when any check fails.
// Usage: node .claude/skills/verify/scripts/doctor.mjs --run-id <id> [--skip-cf] [--save]
//   --skip-cf  skip the Cloudflare account checks (cf whoami + pnpm cf:smoke) when offline.
//   --save     also write doctor.json into the run's evidence directory.
import { spawnSync } from "node:child_process";
import {
  api, args, cfJson, fleetNodeIds, groupAlive, listeners, main, pgidOf, readRun, repoRoot, saveJson, stateDir,
} from "./lib.mjs";

await main(async () => {
  const { runId, values } = args({ "skip-cf": { type: "boolean" }, save: { type: "boolean" } });
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

  const run = await readRun(runId);
  check("run state", run, run ? { stateDir: run.stateDir, baseUrl: run.baseUrl } : `no run.json in ${stateDir(runId)}; run launch.mjs`);
  if (run) {
    for (const proc of run.processes) check(`process ${proc.name}`, groupAlive(proc.pgid), { pgid: proc.pgid });
    const owners = listeners(run.port);
    const tracked = new Set(run.processes.flatMap(({ pgid, groups }) => [pgid, ...(groups ?? [])]));
    check(`port ${run.port} owned by this run`, owners.length && owners.every((pid) => tracked.has(pgidOf(pid))),
      { listenerPids: owners, listenerPgids: owners.map(pgidOf), trackedPgids: [...tracked] });

    const health = await api(run.baseUrl, "/api/health").catch((error) => ({ status: 0, json: error.message }));
    check("GET /api/health", health.status === 200 && health.json?.status === "ok", health);

    const nodes = await api(run.baseUrl, "/api/fleet/nodes").catch(() => ({ json: [] }));
    for (const id of fleetNodeIds) {
      const node = Array.isArray(nodes.json) ? nodes.json.find((entry) => entry.id === id) : undefined;
      check(`node ${id} online with Ed25519 key`, node?.status === "online" && /^[A-Za-z0-9_-]{43}$/.test(node.publicKey ?? "") && node.hardware,
        node ? { status: node.status, gpu: node.hardware?.gpus?.[0]?.gpuName, publicKeyChars: node.publicKey?.length } : "missing");
    }
  }

  if (!values["skip-cf"]) {
    try {
      const identity = cfJson(["whoami"]);
      const minutesLeft = identity.expiresAt ? Math.round((Date.parse(identity.expiresAt) - Date.now()) / 60_000) : null;
      check("cf whoami authenticated", identity.authenticated && identity.tokenValid !== false,
        { authSource: identity.authSource?.split(" ")[0], accounts: identity.accounts?.length, tokenMinutesLeft: minutesLeft });
    } catch (error) {
      check("cf whoami authenticated", false, error.message);
    }
    const smoke = spawnSync("pnpm", ["--silent", "cf:smoke"], { cwd: repoRoot, encoding: "utf8" });
    let parsed = null;
    try { parsed = JSON.parse(smoke.stdout); } catch { /* reported below */ }
    check("pnpm cf:smoke (Vectorize cloud-weave-tools + AI Gateway cloud-weave-gateway)",
      smoke.status === 0 && parsed?.vectorize === "cloud-weave-tools" && parsed?.aiGateway === "cloud-weave-gateway",
      parsed ?? (smoke.stderr || smoke.stdout).trim());
  }

  const ok = checks.every((entry) => entry.ok);
  const report = { runId, ok, checkedAt: new Date().toISOString(), checks };
  if (values.save) await saveJson(runId, "doctor.json", report);
  for (const entry of checks) console.log(`${entry.ok ? "PASS" : "FAIL"}  ${entry.name}  ${JSON.stringify(entry.detail)}`);
  console.log(ok ? "doctor: instance is worth driving" : "doctor: do NOT drive this instance; fix the FAIL lines first");
  if (!ok) process.exitCode = 1;
});
