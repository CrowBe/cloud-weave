#!/usr/bin/env node
// Tear down exactly the process groups launch.mjs recorded for a run, then remove its disposable state.
// Evidence under .verify-evidence/verify-skill-proof/<run-id>/ is never touched. Safe to rerun.
// Usage: node .claude/skills/verify/scripts/cleanup.mjs --run-id <id>
import { copyFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  args, descendantGroups, ensureEvidence, evidenceDir, groupAlive, listeners, main, portIsFree, readRun, saveJson, signalGroup, stateDir, waitFor,
} from "./lib.mjs";

async function stop(proc) {
  // Groups recorded at launch plus any the root has spawned since; all descend from a PID this run started.
  const groups = [...new Set([proc.pgid, ...(proc.groups ?? []), ...descendantGroups(proc.pid)])].filter(groupAlive);
  if (!groups.length) return { groups: [], result: "already-exited" };
  for (const group of groups) signalGroup(group, "SIGTERM");
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (!groups.some(groupAlive)) return { groups, result: "SIGTERM" };
    await delay(200);
  }
  const stubborn = groups.filter(groupAlive);
  for (const group of stubborn) signalGroup(group, "SIGKILL");
  await waitFor("process groups to exit after SIGKILL", async () => stubborn.some(groupAlive) ? undefined : true, 5000);
  return { groups, result: "SIGKILL", killed: stubborn };
}

await main(async () => {
  const { runId } = args();
  const run = await readRun(runId);
  const state = stateDir(runId);
  await ensureEvidence(runId);
  if (!run) {
    await rm(state, { recursive: true, force: true });
    console.log(JSON.stringify({ runId, note: "no run.json; nothing tracked to stop", evidenceDir: evidenceDir(runId) }, null, 2));
    return;
  }

  const stopped = [];
  // Fleet first so nodes disconnect cleanly, then the control plane.
  for (const proc of [...run.processes].reverse()) stopped.push({ name: proc.name, pid: proc.pid, ...await stop(proc) });

  await waitFor(`port ${run.port} to be released`, async () => await portIsFree(run.port) ? true : undefined, 15_000);
  // Keep the process logs as evidence before the state directory goes.
  for (const proc of run.processes) await copyFile(proc.log, join(run.evidenceDir, `${proc.name}.log`)).catch(() => {});
  await copyFile(join(state, "run.json"), join(run.evidenceDir, "run.json")).catch(() => {});
  await rm(state, { recursive: true, force: true });

  const report = {
    runId, stopped, port: run.port, portFree: await portIsFree(run.port), portListeners: listeners(run.port),
    stateDirRemoved: state, evidenceDir: run.evidenceDir, finishedAt: new Date().toISOString(),
  };
  await saveJson(runId, "cleanup.json", report);
  console.log(JSON.stringify(report, null, 2));
});
